import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as policyModule from '../src/browser-policy.mjs';

const currentConfig = () => ({ browser: { defaultProfile: 'daily', profiles: {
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
// trigger "event", names no sender ID, and lists the run that started the command in execRequestOwners.
const ownerDm = 'agent:main:telegram:direct:6630894248:thread:6630894248:17619';
const ownerTurn = (overrides = {}) => ({ sessionKey: ownerDm, sessionId: 'dm-incarnation', runId: 'owner-run', toolCallId: 'exec-call',
  requester: { senderIsOwner: true, senderId: '6630894248', channel: 'telegram', accountId: 'default' }, ...overrides });
const owned = (runId = 'owner-run', sessionKey = ownerDm, sessionId = 'dm-incarnation') => [{ runId, sessionKey, sessionId }];
const completion = (overrides = {}) => ({ sessionKey: ownerDm, sessionId: 'dm-incarnation', runId: 'event-run', toolCallId: 'browser-call', trigger: 'event',
  requester: { channel: 'telegram', accountId: 'default', senderIsOwner: true }, execRequestOwners: owned(), ...overrides });
const execCall = { toolName: 'exec', params: { command: 'sleep 60', yieldMs: 10000 } };

test('a completion of the owner\'s own command in the owner\'s DM may use the browser', () => {
  const f = fixture();
  assert.equal(f.policy.evaluate(execCall, ownerTurn()), undefined);
  for (const requester of [{ channel: 'telegram', senderIsOwner: true }, { channel: 'internal' }, undefined])
    assert.equal(f.policy.evaluate(event(), completion({ requester })), undefined, JSON.stringify(requester));
  for (const toolName of ['node_browser_1', 'tools.browser', 'browser_2']) assert.equal(f.policy.evaluate({ ...event(), toolName }, completion()), undefined);
  // An omitted target is pinned to the host as for any owner turn, and routing stays confined.
  assert.deepEqual(f.policy.evaluate({ toolName: 'browser', params: { action: 'tabs' } }, completion()), { params: { action: 'tabs', target: 'host' } });
  for (const params of [{ target: 'node' }, { profile: 'other' }, { cdpUrl: 'http://localhost:9999' }, { action: 'start' }]) assert.equal(f.policy.evaluate(event(params), completion())?.allow, false, JSON.stringify(params));
  // A plain direct session and a dm-style key work the same way.
  for (const sessionKey of ['agent:main:telegram:direct:6630894248', 'agent:main:telegram:dm:6630894248']) {
    f.policy.evaluate(execCall, ownerTurn({ sessionKey, runId: sessionKey + '-run' }));
    assert.equal(f.policy.evaluate(event(), completion({ sessionKey, execRequestOwners: owned(sessionKey + '-run', sessionKey) })), undefined, sessionKey);
  }
});

test('a completion turn keeps the availability and configuration checks', () => {
  const f = fixture(); f.policy.evaluate(execCall, ownerTurn()); f.available = false;
  assert.equal(f.policy.evaluate(event(), completion()).allow, false);
  f.available = true; f.config.browser.defaultProfile = 'other';
  assert.equal(f.policy.evaluate(event(), completion()).allow, false); assert.equal(f.drift, 1);
});

test('a command started by a completion turn still names the owner\'s run, and its completion is allowed', () => {
  const f = fixture();
  f.policy.evaluate(execCall, ownerTurn());
  assert.equal(f.policy.evaluate(execCall, completion()), undefined);
  assert.equal(f.policy.evaluate(event(), completion({ runId: 'second-event-run' })), undefined);
  // The completion turn's own run is never recorded as the owner's.
  assert.equal(f.policy.evaluate(event(), completion({ runId: 'third-event-run', execRequestOwners: owned('event-run') }))?.allow, false);
});

test('a completion in a group chat or the shared main session is still refused', () => {
  const f = fixture();
  for (const sessionKey of ['agent:main:googlechat:group:spaces/demo', 'agent:main:main', 'agent:main:whatsapp:group:1@g.us']) {
    assert.equal(f.policy.evaluate(execCall, ownerTurn({ sessionKey, runId: sessionKey + '-run' })), undefined);
    assert.equal(f.policy.evaluate(event(), completion({ sessionKey, execRequestOwners: owned(sessionKey + '-run', sessionKey) }))?.allow, false, sessionKey);
  }
  assert.equal(f.policy.evaluate(event(), { ...identity(), sessionKey: 'agent:main:googlechat:group:spaces/demo' }), undefined, 'the owner\'s own group turn keeps its access');
});

test('a completion is refused when another person started the command or the turn names a sender', () => {
  const f = fixture(), stranger = 'agent:main:telegram:direct:999';
  assert.equal(f.policy.evaluate(execCall, ownerTurn({ sessionKey: stranger, runId: 'stranger-run', requester: { senderIsOwner: false, senderId: '999', channel: 'telegram' } })), undefined, 'non-browser tools are not this policy\'s to refuse');
  assert.equal(f.policy.evaluate(event(), completion({ sessionKey: stranger, execRequestOwners: owned('stranger-run', stranger) }))?.allow, false);
  f.policy.evaluate(execCall, ownerTurn());
  for (const requester of [{ channel: 'telegram', senderIsOwner: false }, { channel: 'telegram', senderId: '999' }, { channel: 'telegram', senderIsOwner: false, senderId: '999' },
    { channel: 'telegram', senderIsOwner: true, senderId: '' }, { channel: 'telegram', senderIsOwner: true, senderId: undefined }, null, 'owner'])
    assert.equal(f.policy.evaluate(event(), completion({ requester }))?.allow, false, JSON.stringify(requester));
  // A command the owner started in a group, whose completion is routed to the DM, names the group run.
  f.policy.evaluate(execCall, ownerTurn({ sessionKey: 'agent:main:googlechat:group:spaces/demo', runId: 'group-run' }));
  assert.equal(f.policy.evaluate(event(), completion({ execRequestOwners: owned('group-run', 'agent:main:googlechat:group:spaces/demo') }))?.allow, false);
  assert.equal(f.policy.evaluate(event(), completion({ execRequestOwners: owned('group-run') }))?.allow, false);
});

test('a host event without provenance tied to an owner run in this DM is refused', () => {
  const f = fixture();
  f.policy.evaluate(execCall, ownerTurn());
  f.policy.evaluate(execCall, ownerTurn({ sessionKey: 'agent:main:whatsapp:direct:+16502841993', runId: 'whatsapp-run' }));
  const denied = (overrides, label) => assert.equal(f.policy.evaluate(event(), completion(overrides))?.allow, false, label);
  // A webhook wake, device notification, cron notice or restart resume: OpenClaw may call it the owner's, but names
  // no run it continues, as for the completion of an exec run with background: true.
  for (const execRequestOwners of [undefined, null, [], {}, 'owner-run', [null], [{}], [{ runId: '' }], owned('unknown-run'), [...owned(), ...owned('unknown-run')],
    owned('owner-run', 'agent:main:telegram:direct:999'), [{ runId: 'owner-run', sessionKey: ownerDm }], owned('owner-run', ownerDm, 'other-incarnation'),
    owned('whatsapp-run', 'agent:main:whatsapp:direct:+16502841993'), owned('whatsapp-run'), [, ...owned()]]) denied({ execRequestOwners }, JSON.stringify(execRequestOwners));
  for (const trigger of [undefined, 'user', 'cron', 'heartbeat', 'memory', 'Event']) denied({ trigger }, String(trigger));
  for (const field of ['sessionKey', 'sessionId', 'runId', 'toolCallId']) denied({ [field]: undefined }, field);
  denied({ runId: 'owner-run' }, 'a turn claiming to be the run it continues');
  for (const sessionKey of ['agent:main:cron:job', 'agent:main:subagent:child', 'agent:main:telegram:direct:6630894248:subagent:x', 'agent:main:hook:inbox', ' ' + ownerDm, ownerDm + '\n'])
    denied({ sessionKey, execRequestOwners: owned('owner-run', sessionKey) }, sessionKey);
  // Owner runs are remembered by the policy that saw them; a reloaded plugin starts with none.
  assert.equal(fixture().policy.evaluate(event(), completion())?.allow, false);
});

test('a refused owner turn does not vouch for its completions', () => {
  const f = fixture();
  f.policy.evaluate(execCall, ownerTurn({ requester: { senderIsOwner: true, channel: 'telegram' } }));
  f.policy.evaluate(execCall, ownerTurn({ runId: 'no-call-run', toolCallId: undefined }));
  f.policy.evaluate(execCall, ownerTurn({ runId: 'member-run', requester: { senderIsOwner: false, senderId: '6630894248', channel: 'telegram' } }));
  for (const runId of ['owner-run', 'no-call-run', 'member-run']) assert.equal(f.policy.evaluate(event(), completion({ execRequestOwners: owned(runId) }))?.allow, false, runId);
});

test('owner runs survive a compaction that renews the session incarnation, and the least recently used are dropped first', () => {
  const f = fixture();
  f.policy.evaluate(execCall, ownerTurn());
  // Compaction mid-run: OpenClaw moves the command's owner to the new incarnation, and the turn runs in it.
  assert.equal(f.policy.evaluate(event(), completion({ sessionId: 'compacted', execRequestOwners: owned('owner-run', ownerDm, 'compacted') })), undefined);
  for (let i = 0; i < 1023; i++) f.policy.evaluate(execCall, ownerTurn({ runId: 'filler-' + i }));
  assert.equal(f.policy.evaluate(event(), completion()), undefined, 'a use moves the run to the back');
  f.policy.evaluate(execCall, ownerTurn({ runId: 'filler-last' }));
  assert.equal(f.policy.evaluate(event(), completion({ execRequestOwners: owned('filler-0') }))?.allow, false, 'the least recently used run is gone');
  assert.equal(f.policy.evaluate(event(), completion()), undefined);
});

test('a refused call is logged by the shape of its host context, without identifiers', () => {
  const f = fixture(), lines = [];
  f.api.logger = { info: line => lines.push(line) };
  f.policy.evaluate(execCall, ownerTurn());
  f.policy.evaluate(event(), completion({ requester: { channel: 'telegram', senderIsOwner: false } }));
  f.policy.evaluate(event(), { ...completion({ trigger: 'Ev\nil', execRequestOwners: undefined }), runId: undefined });
  assert.equal(f.policy.evaluate(event(), completion()), undefined);
  assert.equal(lines.length, 2);
  const shape = line => JSON.parse(line.slice(line.indexOf('{')));
  assert.deepEqual(shape(lines[0]), { trigger: 'event', senderIsOwner: false, senderId: 'absent', channel: true, session: 'direct', missing: [], execRequestOwners: 1, rememberedOwners: 1 });
  assert.deepEqual(shape(lines[1]), { trigger: 'other', senderIsOwner: true, senderId: 'absent', channel: true, session: 'direct', missing: ['runId'], execRequestOwners: 0, rememberedOwners: 0 });
  for (const line of lines) assert.doesNotMatch(line, /6630894248|owner-run|event-run|dm-incarnation|telegram/);
});

test('non-browser tools are never refused or broken by malformed host context', () => {
  const f = fixture();
  for (const ctx of [undefined, null, {}, { requester: null }, { requester: 'x', trigger: 'event' }, completion({ execRequestOwners: [null, 1] }), ownerTurn({ sessionKey: 7 })])
    for (const toolName of ['exec', 'read', 'browser_handoff']) assert.equal(f.policy.evaluate({ toolName, params: {} }, ctx), undefined);
});
