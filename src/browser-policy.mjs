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

// A finished background exec, a tool handoff and other host events start a turn (trigger "event") with no sender ID.
// OpenClaw decides itself whether such a turn carries the owner's authority, from the owner's own earlier command or
// operator session, and says so with requester.senderIsOwner. That turn may use the browser only in a direct
// conversation whose channel and peer the current config names exactly in commands.ownerAllowFrom: the owner's own
// DM, and its threads. The main session is excluded because every DM shares it under OpenClaw's default dmScope.
// Groups, other people's DMs, cron and subagent turns, and a turn naming any sender ID stay refused.
const ownerDirectPeer = key => typeof key === 'string' && authorizedSession(key, []) ? key.match(/^agent:[^:]+:([a-z0-9_-]+):(?:direct|dm):([^:\s]+)(?::thread:[^\s]+)?$/) : null;
function ownerDirectEventTurn(ctx, config) {
  const requester = ctx.requester;
  if (ctx.trigger !== 'event' || !requester || typeof requester !== 'object' || requester.senderIsOwner !== true || 'senderId' in requester ||
      ![requester.channel, ctx.sessionKey, ctx.sessionId, ctx.runId, ctx.toolCallId].every(nonempty)) return false;
  const peer = ownerDirectPeer(ctx.sessionKey), owners = config?.commands?.ownerAllowFrom;
  return Boolean(peer) && Array.isArray(owners) && owners.includes(peer[1] + ':' + peer[2]);
}
// What a refused call's host context looked like, without any identifier, so a refusal can be traced in the log.
function refusalShape(ctx) {
  const requester = ctx?.requester, key = ctx?.sessionKey;
  return JSON.stringify({
    trigger: typeof ctx?.trigger === 'string' ? (/^[a-z_]{1,24}$/.test(ctx.trigger) ? ctx.trigger : 'other') : typeof ctx?.trigger,
    senderIsOwner: typeof requester?.senderIsOwner === 'boolean' ? requester.senderIsOwner : typeof requester?.senderIsOwner,
    senderId: requester && typeof requester === 'object' && 'senderId' in requester ? (nonempty(requester.senderId) ? 'present' : 'malformed') : 'absent',
    channel: nonempty(requester?.channel), execRequestOwners: Array.isArray(ctx?.execRequestOwners) ? ctx.execRequestOwners.length : 0,
    session: typeof key !== 'string' ? 'absent' : /:(?:group|channel):/i.test(key) ? 'group' : /^agent:[^:]+:main$/i.test(key) ? 'main' : ownerDirectPeer(key) ? 'direct' : 'other',
    missing: ['sessionKey', 'sessionId', 'runId', 'toolCallId'].filter(field => !nonempty(ctx?.[field])),
  });
}

export function createBrowserAccessPolicy({ api, binding, assertAvailable }) {
  return {
    id: 'clawser-browser-access',
    description: 'Verified native owner turns only, confined to the pinned existing host browser and handoff automation fence',
    evaluate(event, ctx) {
      if (!browserTool(event.toolName)) return;
      const requester = ctx?.requester;
      // Native administrative HTTP turns carry authenticated operator authority
      // without a person-level sender ID. Confine that shape to canonical main
      // webchat turns; a supplied malformed identity never becomes "absent".
      const administrativeMain = requester?.senderIsOwner === true && requester.channel === 'webchat' && !('senderId' in requester) &&
        typeof ctx.sessionKey === 'string' && ctx.sessionKey.trim() === ctx.sessionKey && /^agent:[^:]+:main$/.test(ctx.sessionKey) &&
        (!('channelId' in ctx) || ctx.channelId === 'webchat');
      const verifiedOwner = requester?.senderIsOwner === true && [requester.channel, ctx.sessionKey, ctx.sessionId, ctx.runId, ctx.toolCallId].every(nonempty) &&
        (nonempty(requester.senderId) || administrativeMain) && authorizedSession(ctx.sessionKey, api.pluginConfig?.ownerGroupSessions);
      let ownerEvent = false;
      if (!verifiedOwner && ctx && typeof ctx === 'object') {
        try { ownerEvent = ownerDirectEventTurn(ctx, api.runtime?.config?.current?.()); } catch { ownerEvent = false; }
      }
      if (!verifiedOwner && !ownerEvent) {
        api.logger?.info?.('Browser Handoff refused a browser call outside a verified owner turn: ' + refusalShape(ctx));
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
