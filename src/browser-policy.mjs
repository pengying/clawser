import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { authorizedSession } from './authorization.mjs';
import { browserBindingKey, currentBrowserConfig, resolveHandoffBrowser } from './browser-config.mjs';

export const browserTool = name => /(?:^|[.:_])browser(?:_\d+)?$/.test(name || '');
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

// Match the host's JSON-schema default application without mutating either
// current operator settings or the SDK's validated registration settings.
function withDefaults(value, schema = manifest.configSchema) {
  if (value === undefined) return schema.default;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result = { ...value };
  for (const [key, child] of Object.entries(schema.properties || {})) {
    const normalized = withDefaults(value[key], child);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
}

const freeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};
export function browserConfigurationState(config, pluginConfig = {}, { requireEnabledEntry = false } = {}) {
  const liveEntry = config?.plugins?.entries?.['browser-handoff'];
  if (requireEnabledEntry && liveEntry?.enabled !== true) throw new Error('Browser Handoff requires an explicitly enabled current plugin entry');
  const normalized = withDefaults(pluginConfig);
  if (liveEntry && (liveEntry.enabled === false || canonical(withDefaults(liveEntry.config || {})) !== canonical(normalized)))
    throw new Error('Browser Handoff plugin configuration changed or is disabled');
  const binding = resolveHandoffBrowser({ config, pluginConfig });
  return { config, binding, fingerprint: canonical([
    browserBindingKey(binding), config.browser.defaultProfile, normalized,
    liveEntry ? { enabled: liveEntry.enabled !== false, config: withDefaults(liveEntry.config || {}) } : null,
    Object.keys(binding.profiles).sort().map(profile => [profile, config.browser.profiles[profile]]), config.browser.attachOnly,
  ]) };
}
export function prepareBrowserConfiguration({ config, pluginConfig = {}, requireEnabledEntry = false }) {
  const initial = browserConfigurationState(config, pluginConfig, { requireEnabledEntry });
  const entry = config.plugins?.entries?.['browser-handoff'];
  // Preparation retains only immutable browser binding inputs, never unrelated
  // channel/provider credentials from the host registration snapshot.
  const snapshot = structuredClone({ pluginConfig, config: {
    browser: { enabled: config.browser.enabled, defaultProfile: config.browser.defaultProfile, attachOnly: config.browser.attachOnly,
      profiles: Object.fromEntries(Object.keys(initial.binding.profiles).map(profile => [profile, config.browser.profiles[profile]])) },
    ...(entry ? { plugins: { entries: { 'browser-handoff': { enabled: entry.enabled, config: entry.config } } } } : {}),
  } });
  return freeze({ ...browserConfigurationState(snapshot.config, snapshot.pluginConfig, { requireEnabledEntry }), pluginConfig: snapshot.pluginConfig, requireEnabledEntry });
}

// Intended registration settings can be prepared before native hot activation
// commits them. Only pinning a fresh matching runtime read grants authority.
export function createBrowserBindingGuard(api, { onDrift = () => {} } = {}) {
  let pinned, fingerprint, fault, requireEnabledEntry = false;
  const read = (required = requireEnabledEntry) => browserConfigurationState(currentBrowserConfig(api), api.pluginConfig || {}, { requireEnabledEntry: required });
  return {
    prepare() {
      let supported;
      try { supported = typeof api.runtime?.config?.current === 'function'; } catch { /* unavailable runtime */ }
      if (!supported) throw new Error('Current browser configuration API is unavailable');
      return prepareBrowserConfiguration({ config: api.config, pluginConfig: api.pluginConfig, requireEnabledEntry: true });
    },
    matches(prepared) {
      try { return read(prepared.requireEnabledEntry).fingerprint === prepared.fingerprint; } catch { return false; }
    },
    pin(prepared) {
      const state = read(prepared?.requireEnabledEntry);
      if (prepared && state.fingerprint !== prepared.fingerprint) throw new Error('Browser Handoff is awaiting configuration publication');
      pinned = state.binding; fingerprint = state.fingerprint; fault = undefined; requireEnabledEntry = prepared?.requireEnabledEntry === true;
      return pinned;
    },
    current() {
      if (fault) throw new Error(fault);
      if (!pinned) throw new Error('Browser Handoff service browser binding is unavailable');
      try {
        const state = read();
        if (state.fingerprint !== fingerprint) throw new Error('Browser configuration changed');
        return state;
      } catch {
        fault = 'Browser Handoff current configuration changed or is unavailable; restart and reconcile the service';
        onDrift();
        throw new Error(fault);
      }
    },
  };
}

const actions = new Set(['status', 'tabs', 'open', 'focus', 'close', 'navigate', 'snapshot', 'screenshot', 'pdf', 'download', 'waitfordownload', 'console', 'errors', 'requests', 'text', 'act', 'upload', 'dialog', 'emulate']);
const routeOverrides = ['node', 'baseUrl', 'cdpUrl', 'endpoint', 'endpointUrl', 'browserUrl', 'wsEndpoint', 'browser', 'systemProfile', 'into', 'dashboard', 'cdpPort', 'executablePath', 'userDataDir', 'driver', 'engine', 'attachOnly'];
export function assertBrowserRoute(event, state) {
  const params = event.params || {};
  if (params.target !== 'host') throw new Error('Browser access requires target="host" and the configured browser profile');
  if (routeOverrides.some(key => params[key] !== undefined)) throw new Error('Browser routing overrides are unavailable; use the configured host browser profile');
  const profile = params.profile === undefined ? state.config.browser.defaultProfile : params.profile;
  if (!actions.has(params.action)) throw new Error(`Browser profile management and browser startup are unavailable; use action="tabs" with target="host" and profile="${state.config.browser.defaultProfile}"`);
  if (!nonempty(profile) || profile.trim() !== profile || !Object.hasOwn(state.binding.profiles, profile))
    throw new Error('Only the configured host browser profile is permitted');
  return profile;
}

// The owner's own direct conversations and their threads. Not the main session, which every DM shares under
// OpenClaw's default dmScope, and never a group or channel.
const directSession = key => typeof key === 'string' && key.trim() === key && authorizedSession(key, []) &&
  /^agent:[^:\s]+:[a-z0-9_-]+:(?:direct|dm):[^:\s]/.test(key) && !/:(?:group|channel):/i.test(key);
const OWNER_RUN_LIMIT = 1024;
const ownerRunKey = (sessionKey, runId) => sessionKey + '\n' + runId;

// A finished exec or a tool handoff starts a new turn (trigger "event") with no sender ID. OpenClaw lists the runs
// that started the commands such a turn continues in execRequestOwners, which comes from process-local state that no
// client, model, message or plugin can set. Such a turn may use the browser when it runs in a direct session and
// every run it continues is one this policy saw pass the full owner check in that same session, in the session
// incarnation the turn runs in.
// OpenClaw's requester.senderIsOwner is not enough on its own: it also marks webhook wakes, device notifications,
// cron failure notices and restart resumes, and the policy context cannot tell those from an exec completion. An
// exec run with background: true passes no request owners, so its completion stays refused.
function continuesOwnerRun(ctx, ownerRuns) {
  const requester = ctx.requester, owners = ctx.execRequestOwners;
  if (ctx.trigger !== 'event' || ![ctx.sessionKey, ctx.sessionId, ctx.runId, ctx.toolCallId].every(nonempty) || !directSession(ctx.sessionKey)) return false;
  if (requester !== undefined && (!requester || typeof requester !== 'object' || requester.senderIsOwner === false || 'senderId' in requester)) return false;
  return Array.isArray(owners) && owners.length > 0 && Object.keys(owners).length === owners.length && owners.every(owner =>
    nonempty(owner?.runId) && owner.runId !== ctx.runId && owner.sessionKey === ctx.sessionKey && owner.sessionId === ctx.sessionId &&
    ownerRuns.has(ownerRunKey(ctx.sessionKey, owner.runId)));
}
// What a refused call's host context looked like, without any identifier, so a refusal can be traced in the log.
const triggers = new Set(['user', 'event', 'cron', 'heartbeat', 'memory']);
function refusalShape(ctx, ownerRuns) {
  const requester = ctx?.requester, key = ctx?.sessionKey, owners = Array.isArray(ctx?.execRequestOwners) ? ctx.execRequestOwners : [];
  return JSON.stringify({
    trigger: triggers.has(ctx?.trigger) ? ctx.trigger : ctx?.trigger === undefined ? 'absent' : 'other',
    senderIsOwner: typeof requester?.senderIsOwner === 'boolean' ? requester.senderIsOwner : typeof requester?.senderIsOwner,
    senderId: requester && typeof requester === 'object' && 'senderId' in requester ? (nonempty(requester.senderId) ? 'present' : 'malformed') : 'absent',
    channel: nonempty(requester?.channel),
    session: typeof key !== 'string' ? 'absent' : /:(?:group|channel):/i.test(key) ? 'group' : /^agent:[^:]+:main$/i.test(key) ? 'main' : directSession(key) ? 'direct' : 'other',
    missing: ['sessionKey', 'sessionId', 'runId', 'toolCallId'].filter(field => !nonempty(ctx?.[field])),
    execRequestOwners: owners.length,
    rememberedOwners: typeof key === 'string' ? owners.filter(owner => nonempty(owner?.runId) && ownerRuns.has(ownerRunKey(key, owner.runId))).length : 0,
  });
}

export function createBrowserAccessPolicy({ api, binding, assertAvailable }) {
  // Runs that passed the full owner check in a direct session, by session and run. Kept per policy generation in
  // memory only, as OpenClaw keeps its exec owners, so after a reload or restart older commands' completions are
  // refused. Least recently used first out.
  const ownerRuns = new Set();
  const remember = key => {
    ownerRuns.delete(key); ownerRuns.add(key);
    if (ownerRuns.size > OWNER_RUN_LIMIT) ownerRuns.delete(ownerRuns.values().next().value);
  };
  return {
    id: 'clawser-browser-access',
    description: 'Verified native owner turns only, confined to the pinned existing host browser and handoff automation fence',
    evaluate(event, ctx) {
      const requester = ctx?.requester;
      // Native administrative HTTP turns carry authenticated operator authority
      // without a person-level sender ID. Confine that shape to canonical main
      // webchat turns; a supplied malformed identity never becomes "absent".
      const administrativeMain = requester?.senderIsOwner === true && requester.channel === 'webchat' && !('senderId' in requester) &&
        typeof ctx.sessionKey === 'string' && ctx.sessionKey.trim() === ctx.sessionKey && /^agent:[^:]+:main$/.test(ctx.sessionKey) &&
        (!('channelId' in ctx) || ctx.channelId === 'webchat');
      const verifiedOwner = requester?.senderIsOwner === true && [requester.channel, ctx.sessionKey, ctx.sessionId, ctx.runId, ctx.toolCallId].every(nonempty) &&
        (nonempty(requester.senderId) || administrativeMain) && authorizedSession(ctx.sessionKey, api.pluginConfig?.ownerGroupSessions);
      // Every tool call passes here, so the owner's exec call is recorded before its completion arrives.
      if (verifiedOwner && directSession(ctx.sessionKey)) remember(ownerRunKey(ctx.sessionKey, ctx.runId));
      if (!browserTool(event.toolName)) return;
      const continuation = !verifiedOwner && Boolean(ctx) && typeof ctx === 'object' && continuesOwnerRun(ctx, ownerRuns);
      if (continuation) for (const owner of ctx.execRequestOwners) remember(ownerRunKey(ctx.sessionKey, owner.runId));
      if (!verifiedOwner && !continuation) {
        api.logger?.info?.('Browser Handoff refused a browser call outside a verified owner turn: ' + refusalShape(ctx, ownerRuns));
        return { allow: false, reason: 'Verified owner browser access requires a complete current native invocation in an authorized conversation' };
      }
      // OpenClaw's browser tool defaults an omitted target to the host, and
      // agents follow that guidance. Pin the omission instead of refusing it.
      const params = event.params?.target === undefined ? { ...event.params, target: 'host' } : event.params;
      try {
        assertAvailable();
        assertBrowserRoute({ ...event, params }, binding.current());
      } catch (error) { return { allow: false, reason: error.message }; }
      if (params !== event.params) return { params };
    },
  };
}

export function registerBrowserAccessPolicy(api, options) {
  if (typeof api.registerTrustedToolPolicy !== 'function') throw new Error('Browser Handoff requires the native registerTrustedToolPolicy SDK API');
  api.registerTrustedToolPolicy(createBrowserAccessPolicy({ api, ...options }));
}

export function monitorBrowserBinding(binding, scheduler = globalThis) {
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true; scheduler.clearInterval(timer);
  };
  const timer = scheduler.setInterval(() => {
    try { binding.current(); }
    catch { stop(); }
  }, 1000);
  timer.unref?.();
  return stop;
}
