import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { captureSetupActivation, waitForSetupActivation } from './setup-activation.mjs';
import { BROWSER_LAUNCHERS, LAUNCHER_SCRIPT, cdpUrlFor, chromeArgs, renderUnits, unitNames } from './host-units.mjs';
import { freeDisplay, xauthorityEntry } from './host-display.mjs';
import { classifyOwner, findBrowserBinary, portHolder, portInUse, showProperties } from './host-browser.mjs';
import { describeHostPlan, installHostDeps, planHostDeps, verifyHostDeps } from './host-deps.mjs';
import { resolveHandoffBrowser } from './browser-config.mjs';
import { afterTakeover, conflict, discoverExisting, moveCookies, removeCookies, rerunExisting, takeOver } from './host-takeover.mjs';

const identity = 'clawser-setup-v2';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const own = (value, key) => Object.hasOwn(value ?? {}, key);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const json = value => JSON.stringify(value, null, 2) + '\n';
const fieldsMatch = (current, wanted) => object(current) && Object.entries(wanted).every(([key, value]) => current[key] === value) && Object.keys(current).every(key => own(wanted, key));
const profileConfig = cdpPort => ({ cdpUrl: cdpUrlFor(cdpPort), driver: 'openclaw', engine: 'chromium', attachOnly: true });
export const ROLES = ['display', 'windowManager', 'browser', 'supervisor', 'controller'];
// The controller and the plugin read the generator too, to refuse control links on an older config.
export { OPENBOX_GENERATOR } from './window-manager.mjs';
import { OPENBOX_GENERATOR } from './window-manager.mjs';
// openbox falls back to the system menu.xml, which opens a terminal, when its menu file is missing or invalid.
export const EMPTY_OPENBOX_MENU = '<?xml version="1.0" encoding="UTF-8"?>\n<openbox_menu xmlns="http://openbox.org/3.4/menu"/>\n';
// Host settings a setup flag changes. The receipt and controller.json hold only those that differ from these.
export const HOST_SETTING_DEFAULTS = Object.freeze({ tunnel: 'always', tunnelIdleMinutes: 10, viewerIdleMinutes: 10 });
/** The flags given now, else the receipt's, else the defaults; `saved` lists only the non-default ones. */
export function hostSettings(o, receiptSettings = {}) {
  const effective = {}, saved = {};
  for (const [key, fallback] of Object.entries(HOST_SETTING_DEFAULTS)) {
    effective[key] = o[key] ?? receiptSettings[key] ?? fallback;
    if (effective[key] !== fallback) saved[key] = effective[key];
  }
  return { effective, saved };
}
const CDP_PORTS = Array.from({ length: 10 }, (_, i) => 18820 + i);
const resolver = d => d.hostResolver ?? { plan: planHostDeps, install: installHostDeps, verify: verifyHostDeps, describe: describeHostPlan };

export function hostLocations(o, d) {
  const configRoot = d.env.XDG_CONFIG_HOME || join(d.homeDir, '.config');
  if (!isAbsolute(configRoot)) throw new Error('XDG_CONFIG_HOME must be absolute');
  const state = join(o.stateDir, 'state'), runtime = join(state, 'runtime'), desktop = join(d.packageDir, 'runtime/desktop');
  return {
    marker: join(o.stateDir, 'setup.json'), config: join(o.stateDir, 'controller.json'), xauthority: join(o.stateDir, 'xauthority'),
    openboxConfig: join(o.stateDir, 'openbox/rc.xml'), openboxMenu: join(o.stateDir, 'openbox/menu.xml'), profileDir: join(o.stateDir, 'browser/profile'),
    state, socket: join(state, 'desktop.sock'), runtime, supervisorConfig: join(runtime, 'supervisor.json'), control: join(runtime, 'control.sock'), vncDir: join(runtime, 'vnc'),
    binary: join(o.stateDir, 'bin/cloudflared'), assets: join(o.stateDir, 'vendor/novnc-1.7.0'), launchers: join(o.stateDir, 'launchers'),
    unitDir: join(configRoot, 'systemd/user'), names: unitNames(o.stateDir),
    supervisorScript: join(desktop, 'supervisor.py'), openboxScript: join(desktop, 'openbox_config.py'), controllerScript: join(d.packageDir, 'bin/desktop-controller.mjs'),
  };
}

export async function readHostReceipt(o, p, d, h) {
  await h.noSymlinks(o.stateDir, d);
  if (!await h.stat(o.stateDir, d)) return { kind: 'none' };
  await h.privatePath(o.stateDir, 'directory', d);
  if (!await h.stat(p.marker, d)) throw new Error('State path exists without Clawser ownership: ' + o.stateDir);
  await h.privatePath(p.marker, 'file', d);
  const saved = await h.readJson(p.marker, d);
  if (![identity, 'clawser-setup-v1'].includes(saved?.identity) || saved.uid !== d.uid || !/^[a-f0-9-]{36}$/.test(saved.ownerId || '')) throw new Error('Refusing unowned Clawser setup receipt');
  return { kind: saved.identity === identity ? 'v2' : 'v1', saved };
}

/**
 * `cdpPort` defaults to the receipt's; planning a fresh install passes the chosen one. `convertingFrom` is `{ profile, containerName, imageId? }`.
 * Option B (`option: 'existing'`) points the default and the desktop at the named profile and never writes `browser.profiles`.
 */
/** A profile reaches Clawser's browser only at http://127.0.0.1 on the recorded port, the origin the controller and the plugin compare against. */
export function assertProfilePort(name, cdpUrl, cdpPort) {
  const url = new URL(cdpUrl);
  if (url.hostname !== '127.0.0.1' || Number(url.port || 80) !== cdpPort) {
    throw new Error(`Browser profile ${name} now points at ${cdpUrl}, not the browser Clawser runs on port ${cdpPort}; restore it, then rerun setup.`);
  }
}

export async function hostConfigPatch(o, p, saved, d, h, { requireConfigured = false, convertingFrom, cdpPort = saved?.cdpPort, profile = 'clawser', option = 'new' } = {}) {
  const browser = await h.configSection('browser', d), plugins = await h.configSection('plugins', d), tools = await h.configSection('tools', d);
  const existing = option === 'existing', profileName = existing ? profile : 'clawser';
  const owned = browser.profiles?.clawser, entry = plugins.entries?.['browser-handoff'], desktop = entry?.config?.desktop;
  const ours = { enabled: true, socketPath: p.socket, profile: profileName };
  if (existing) {
    let cdpUrl;
    try { cdpUrl = resolveHandoffBrowser({ config: { browser }, pluginConfig: {}, profile: profileName }).cdpUrl; }
    catch (error) { throw new Error(`Browser profile ${profileName} is no longer usable (${error.message}); restore it, then rerun setup.`); }
    assertProfilePort(profileName, cdpUrl, cdpPort);
  } else if (owned !== undefined && (!saved || !fieldsMatch(owned, profileConfig(cdpPort)))) throw new Error('Browser profile clawser is unowned or conflicts with Clawser');
  const inertDesktop = (!saved || saved.pendingInertDesktop === true) && fieldsMatch(desktop, { enabled: false });
  if (!saved && inertDesktop) o.pendingInertDesktop = true;
  const anyEnabled = wanted => typeof desktop?.enabled === 'boolean' && fieldsMatch({ ...desktop, enabled: true }, wanted);
  const ownedDesktop = anyEnabled(ours) || (convertingFrom && anyEnabled({ ...ours, profile: convertingFrom.profile }));
  if (desktop !== undefined && !inertDesktop && !ownedDesktop) {
    // A desktop that an older setup switched off keeps the fields that name it. Say which ones to clear, rather than adopting them.
    const named = desktop?.enabled === false && !saved ? Object.keys(desktop).filter(key => key !== 'enabled') : [];
    throw new Error('Existing browser-handoff desktop config is unowned or conflicts with Clawser' + (named.length ? '. If that desktop is no longer used, run: '
      + named.map(key => 'openclaw config unset plugins.entries.browser-handoff.config.desktop.' + key).join(' and ') + ', then rerun setup.' : ''));
  }
  for (const [name, value] of [['browser.profiles', browser.profiles], ['plugins.entries', plugins.entries], ['plugin config', entry?.config]]) {
    if (value !== undefined && !object(value)) throw new Error('Conflicting ' + name + ' configuration');
  }
  const list = (value, name) => { if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('Conflicting ' + name + ' allowlist'); return value; };
  if (plugins.deny?.includes('browser-handoff') || tools.deny?.includes('browser_handoff')) throw new Error('Existing deny policy conflicts with Clawser; resolve it explicitly before setup');
  const patch = {
    browser: existing ? { defaultProfile: profileName } : { profiles: { clawser: profileConfig(cdpPort) }, defaultProfile: 'clawser' },
    plugins: { entries: { 'browser-handoff': { enabled: true, config: { desktop: ours, cloudflare: { enabled: false } } } } },
    tools: {},
  };
  if (plugins.allow !== undefined) patch.plugins.allow = [...new Set([...list(plugins.allow, 'plugins.allow'), 'browser-handoff'])];
  const toolKey = Array.isArray(tools.allow) && tools.allow.length ? 'allow' : 'alsoAllow';
  if (tools.allow !== undefined) list(tools.allow, 'tools.allow');
  if (tools.alsoAllow !== undefined) list(tools.alsoAllow, 'tools.alsoAllow');
  patch.tools[toolKey] = [...new Set([...(tools[toolKey] || []), 'browser_handoff'])];
  if (requireConfigured && ((!existing && !fieldsMatch(owned, profileConfig(cdpPort))) || !fieldsMatch(desktop, ours) || entry?.enabled !== true || !tools[toolKey]?.includes('browser_handoff') || (plugins.allow && !plugins.allow.includes('browser-handoff')) || browser.defaultProfile !== profileName)) throw new Error('Owned OpenClaw browser/profile/plugin/tool configuration is incomplete; rerun setup');
  return patch;
}

const changedOutside = path => path + ' was changed outside Clawser; restore it or remove it, then rerun setup';
const unowned = path => path + ' exists but Clawser does not own it; move it away, then rerun setup';
const unitPath = (p, name) => join(p.unitDir, name);

// rc.xml has no desired text: it is generated once, so only its recorded digest can vouch for it.
async function classify(path, desired, recorded, d, h) {
  await h.noSymlinks(path, d);
  const info = await h.stat(path, d);
  if (!info) return 'write';
  const actual = info.isFile() ? sha256(await d.fs.readFile(path)) : undefined;
  const state = desired !== undefined && actual === sha256(desired) ? 'current' : recorded && actual === recorded ? desired === undefined ? 'current' : 'rewrite' : undefined;
  if (!state) throw new Error(recorded ? changedOutside(path) : unowned(path));
  await h.privatePath(path, 'file', d);
  return state;
}

async function unitStatus(name, p, d) {
  const status = showProperties(await d.run('systemctl', ['--user', 'show', name, '--property=LoadState,FragmentPath,ActiveState,ActiveEnterTimestampMonotonic', '--no-pager']));
  if (status.LoadState !== 'not-found' && status.FragmentPath !== unitPath(p, name)) throw new Error('Refusing unmanaged conflicting user service: ' + name);
  return status;
}

// openbox reads rc.xml when it starts. One that became active before the file was last written still runs an older
// config, as after a setup run that failed between the write and the restart. ActiveEnterTimestampMonotonic is in
// microseconds of CLOCK_MONOTONIC, which every systemd reports; the file's mtime is wall time, so a second of slack.
export async function wmPredatesConfig(status, path, d) {
  const entered = Number(status?.ActiveEnterTimestampMonotonic);
  if (status?.ActiveState !== 'active' || !Number.isFinite(entered) || entered <= 0) return false;
  const info = await d.fs.stat(path).catch(() => undefined);
  if (!info?.isFile()) return false;
  // Both clocks are the host's own: systemd's monotonic stamp is only meaningful against the real clocks.
  const enteredAt = Date.now() - (Number(process.hrtime.bigint() / 1000n) - entered) / 1000;
  return info.mtimeMs > enteredAt + 1000;
}

// The browser's stand-ins for xdg-open and friends (see BROWSER_LAUNCHERS). They close Chrome's own one-click routes
// out of the browser. Someone deliberately saving files over them through Chrome's Save dialog could undo that, but
// that same dialog can already write any file the owner can (see SECURITY.md); doctor reports a changed stand-in.
export async function launchersState(dir, d, h) {
  await h.noSymlinks(dir, d);
  const info = await h.stat(dir, d);
  if (!info) return 'write';
  if (!info.isDirectory() || info.uid !== d.uid) throw new Error(`${dir} is not a folder of this user; move it aside, then rerun setup`);
  if ((info.mode & 0o777) !== 0o700) return 'write';
  const names = (await d.fs.readdir(dir)).sort();
  if (names.join('/') !== [...BROWSER_LAUNCHERS].sort().join('/')) return 'write';
  for (const name of names) {
    const file = await d.fs.lstat(join(dir, name));
    if (!file.isFile() || file.uid !== d.uid || (file.mode & 0o777) !== 0o500 || await d.fs.readFile(join(dir, name), 'utf8') !== LAUNCHER_SCRIPT) return 'write';
  }
  return 'current';
}

async function writeLaunchers(dir, d, h) {
  await h.noSymlinks(dir, d);
  if (await h.stat(dir, d)) {
    await d.fs.chmod(dir, 0o700);
    for (const name of await d.fs.readdir(dir)) await d.fs.rm(join(dir, name), { recursive: true, force: true });
  } else await d.fs.mkdir(dir, { mode: 0o700 });
  for (const name of BROWSER_LAUNCHERS) await d.fs.writeFile(join(dir, name), LAUNCHER_SCRIPT, { mode: 0o500, flag: 'wx' });
}

async function openboxSource(openbox, d, h) {
  for (const path of d.openboxRcPaths ?? [join(dirname(dirname(openbox)), 'etc/xdg/openbox/rc.xml'), '/etc/xdg/openbox/rc.xml']) {
    if ((await h.stat(path, d))?.isFile()) return path;
  }
}

async function checkPort(port, p, d) {
  if (await d.isPortFree(port)) return;
  const holder = await (d.portHolder ?? portHolder)(port, d);
  const owner = holder && classifyOwner(holder.cgroup, d.uid);
  if (owner?.kind === 'user-unit' && Object.values(p.names).includes(owner.unit)) return;
  throw portInUse(port, holder);
}

async function firstFreeCdpPort(d) {
  for (const port of CDP_PORTS) if (await d.isPortFree(port)) return port;
  throw new Error('No free CDP port between 18820 and 18829');
}

export const unitDirMoved = (old, p) => new Error('The systemd user unit folder changed since setup (' + old + ' → ' + p.unitDir + ')');

const convertedFrom = v1 => ({ profile: v1.options?.profile, containerName: v1.options?.containerName, ...v1.imageId ? { imageId: v1.imageId } : {} });
const dockerLeftovers = ({ containerName: name, imageId }) =>
  [...name ? ['docker rm -f ' + name, 'docker network rm ' + name + '-net', 'docker volume rm ' + name + '-profile'] : [], ...imageId ? ['docker image rm ' + imageId] : []];

export const LINGER_OFF = 'Linger is off, so these services stop when you log out. Run: loginctl enable-linger';
/** Whether the user's services keep running after they log out. A failed read counts as off. */
export const lingerOn = d => d.run('loginctl', ['show-user', String(d.uid), '-p', 'Linger', '--value']).then(out => String(out).trim() === 'yes', () => false);

async function linger(d, warnings) {
  if (!await lingerOn(d)) warnings.push(LINGER_OFF);
}

const dockerEra = 'This state folder holds a Docker-era install, which converts to a new browser profile only. Run setup without --browser-profile, or choose another --state-dir.';
const dockerEraFromCdp = name => `This state folder holds a Docker-era install, which converts to a new browser profile only, and your CDP viewer uses browser profile ${name}. Run setup --browser-profile ${name} --state-dir <another folder> to keep its logins, or setup --cdp to keep the CDP viewer.`;
const noWm = 'Chrome popups and dialogs open at 0,0 without stacking';

/** Pure: the unit texts and the two configs they read. `browser` is `{ path, args, env }`; the args already carry the profile folder. */
export function renderHost({ p, display, cdpPort, port, profile, browser, bins, wm, execPath, settings = HOST_SETTING_DEFAULTS }) {
  const cdpUrl = cdpUrlFor(cdpPort);
  const units = renderUnits({
    names: p.names, marker: p.marker, display, xauthority: p.xauthority, xvfb: bins.Xvfb.path, openbox: wm, openboxConfig: p.openboxConfig,
    python: bins.python3.path, supervisorScript: p.supervisorScript, supervisorConfig: p.supervisorConfig,
    node: execPath, controllerScript: p.controllerScript, controllerConfig: p.config, browser, launchers: p.launchers,
  });
  const controller = { stateDir: p.state, profile, port, socketPath: p.socket, noVncAssetsDir: p.assets,
    runtime: { stateDir: p.runtime, controlSocket: p.control, cdpUrl }, transport: { binaryPath: p.binary, startupTimeoutMs: 90_000,
      ...settings.tunnel !== HOST_SETTING_DEFAULTS.tunnel ? { mode: settings.tunnel } : {},
      ...settings.tunnelIdleMinutes !== HOST_SETTING_DEFAULTS.tunnelIdleMinutes ? { idleMs: settings.tunnelIdleMinutes * 60_000 } : {} },
    ...settings.viewerIdleMinutes !== HOST_SETTING_DEFAULTS.viewerIdleMinutes ? { viewer: { idleMs: settings.viewerIdleMinutes * 60_000 } } : {} };
  // The supervisor restarts an idle browser that a package upgrade replaced underneath it, found by this port.
  const supervisor = { display, xauthority: p.xauthority, controlSocket: p.control, vncDir: p.vncDir, cdpUrl, browserPort: Number(new URL(cdpUrl).port), x11vnc: bins.x11vnc.path };
  return { units, controller, supervisor };
}

export async function planHost(o, d, h) {
  const p = hostLocations(o, d), option = o.option === 'existing' ? 'existing' : 'new';
  const receipt = await readHostReceipt(o, p, d, h);
  const v2 = receipt.kind === 'v2' ? receipt.saved : undefined, v1 = receipt.kind === 'v1' ? receipt.saved : undefined;
  if (v2 && (v2.option !== option || v2.profile !== o.profile)) throw new Error(conflict);
  if (v1 && option === 'existing') throw new Error(o.upgradingCdp ? dockerEraFromCdp(o.profile) : dockerEra);
  if (v2 && o.specified.includes('--port') && o.port !== v2.port) throw new Error(conflict);
  if (v2 && v2.unitDir !== p.unitDir) throw unitDirMoved(v2.unitDir, p);
  if (v1?.options?.servicePath && v1.options.servicePath !== unitPath(p, p.names.controller)) throw unitDirMoved(dirname(v1.options.servicePath), p);
  if (v1?.serviceUnit && v1.serviceUnit !== p.names.controller) throw new Error(changedOutside(p.marker));
  // A v1 install that died during its image build never wrote controller.json, so only a recorded digest makes absence a tamper.
  if (v1?.configDigest && !await h.stat(p.config, d)) throw new Error(changedOutside(p.config));
  for (const path of [p.socket, p.control, join(p.vncDir, 'vnc-0000000000000000.sock')]) {
    if (Buffer.byteLength(path) > 107) throw new Error('Socket path ' + path + ' is longer than 107 bytes; choose a shorter --state-dir');
  }
  const found = option !== 'existing' ? undefined : v2 ? await rerunExisting(o, p, v2, d, h) : await discoverExisting(o, p, d, h);
  const browser = found ? found.browser : { path: (await (d.findBrowserBinary ?? findBrowserBinary)(d)).path, existingArgs: [], env: [] };
  const host = await resolver(d).plan(v2?.hostDeps, d, { stat: h.stat, noSymlinks: h.noSymlinks });
  const warnings = [...host.warnings ?? [], ...found?.warnings ?? []], bins = host.binaries;
  const source = bins.openbox && await openboxSource(bins.openbox.path, d, h);
  // The real resolver already warns when openbox is missing; one warning is enough.
  if (!bins.openbox && !warnings.some(text => text.startsWith('openbox '))) warnings.push('openbox is unavailable, so ' + noWm);
  if (bins.openbox && !source) warnings.push('openbox has no rc.xml to start from; ' + noWm);
  // Setup never tightens the person's own folder; it refuses until they do. A linked folder is judged by its target, as doctor does.
  if (found && ((await d.fs.stat(found.userDataDir).catch(() => undefined))?.mode & 0o077)) throw new Error(`${found.userDataDir} is readable by other users, and Clawser's browser keeps cookies protected only by file permissions. Run: chmod 700 ${found.userDataDir}, then rerun setup.`);
  const display = found ? found.display : v2 ? v2.display : await (d.freeDisplay ?? freeDisplay)(d);
  const cdpPort = found ? found.cdpPort : v2 ? v2.cdpPort : await firstFreeCdpPort(d);
  const port = v2 ? v2.port : o.port;
  // A taken-over Chrome holds its own CDP port until the takeover stops it.
  for (const n of found?.sourceCdpUrl ? [port] : [cdpPort, port]) await checkPort(n, p, d);
  const wm = source ? bins.openbox.path : undefined;
  const profile = found ? found.profile : 'clawser', userDataDir = found ? found.userDataDir : p.profileDir;
  const settings = hostSettings(o, v2?.settings);
  const { units, controller, supervisor } = renderHost({ p, display, cdpPort, port, profile, bins, wm, execPath: d.execPath, settings: settings.effective,
    browser: { path: browser.path, args: found ? found.args : chromeArgs({ existing: [], userDataDir, cdpPort }), env: browser.env } });
  const names = ROLES.map(role => p.names[role]).filter(name => units[name]);
  const files = [
    { path: p.xauthority, kind: 'xauthority', consumer: p.names.display },
    // Chrome looks its launchers up on each use, so a rewritten folder needs no browser restart.
    { path: p.launchers, kind: 'launchers' },
    // The empty menu goes first, so rc.xml never names a missing menu file.
    ...wm ? [{ path: p.openboxMenu, text: EMPTY_OPENBOX_MENU, key: 'openboxMenuDigest', recorded: v2?.openboxMenuDigest, consumer: p.names.windowManager },
      { path: p.openboxConfig, key: 'openboxDigest', recorded: v2?.openboxDigest, generator: OPENBOX_GENERATOR, consumer: p.names.windowManager }] : [],
    { path: p.supervisorConfig, text: json(supervisor), key: 'supervisorConfigDigest', recorded: v2?.supervisorConfigDigest, consumer: p.names.supervisor },
    { path: p.config, text: json(controller), key: 'configDigest', recorded: (v2 ?? v1)?.configDigest, consumer: p.names.controller },
    ...names.map(name => ({ path: unitPath(p, name), text: units[name], unit: name, consumer: name,
      recorded: v2?.units?.[name] ?? (v1 && name === p.names.controller ? v1.serviceDigest : undefined) })),
  ];
  // The v1 controller config and unit count as owned under their v1 digests, so classify verifies them too.
  for (const file of files) {
    if (file.kind === 'launchers') file.state = await launchersState(file.path, d, h);
    else if (file.kind !== 'xauthority') file.state = await classify(file.path, file.text, file.recorded, d, h);
    else if (await h.stat(file.path, d)) { await h.privatePath(file.path, 'file', d); file.state = 'current'; }
    else file.state = 'write';
    // An rc.xml an older generator wrote still binds menus and commands, so it is generated again.
    if (file.generator && file.state === 'current' && v2?.openboxGenerator !== file.generator) file.state = 'rewrite';
  }
  const status = {};
  for (const name of names) status[name] = await unitStatus(name, p, d);
  // A v1 receipt names its unit before the image build, so a failed build leaves a unit that was never installed.
  const stop = found ? found.stop : v1 && status[p.names.controller].LoadState !== 'not-found' ? [{ kind: 'unit', unit: p.names.controller }] : [];
  const start = [], restart = [];
  for (const name of names) {
    const unit = files.find(file => file.unit === name);
    const touched = files.some(file => file.consumer === name && file.state !== 'current') || (name === p.names.windowManager && await wmPredatesConfig(status[name], p.openboxConfig, d));
    const active = status[name].ActiveState === 'active' && !stop.some(item => item.unit === name);
    if (unit.state === 'write' || !active) start.push(name);
    else if (touched) restart.push(name);
  }
  await linger(d, warnings);
  const converted = v1 ? convertedFrom(v1) : v2?.convertedFrom;
  const patch = await hostConfigPatch(o, p, v2, d, h, { convertingFrom: converted, cdpPort, profile, option });
  const previousDefaultProfile = v2 ? v2.previousDefaultProfile ?? null : (await h.configSection('browser', d)).defaultProfile ?? null;
  // The Docker-era controller stop, re-stopping a replaced unit and resuming cookies into a stopped browser are not disruptive; closing or taking over a browser is.
  const takesOver = Boolean(found && (found.takeover.length || found.stop.some(item => !item.replaced) || (found.cookies?.migrate && (!found.cookies.resumeFrom || found.cookies.closesBrowser))));
  return {
    option, profile, display, cdpPort, port, userDataDir, settings, ...found?.profileDirectory !== undefined ? { profileDirectory: found.profileDirectory } : {}, ...found?.sourceCdpUrl ? { sourceCdpUrl: found.sourceCdpUrl } : {}, browser, units,
    writes: files.filter(file => file.state !== 'current').map(file => ({ path: file.path, digest: file.text === undefined ? null : sha256(file.text), ...file.unit ? { unit: file.unit } : {}, consumer: file.consumer })),
    start, restart, stop, takeover: found?.takeover ?? [], ...found?.cookies ? { cookies: found.cookies } : {}, staleCookies: found?.staleCookies ?? [],
    disruptive: takesOver || restart.some(name => [p.names.display, p.names.windowManager, p.names.browser].includes(name)),
    warnings, ...converted ? { dockerLeftovers: dockerLeftovers(converted) } : {},
    patch, previousDefaultProfile, hostDeps: host, openboxSource: source, files, convertedFrom: converted, receipt: receipt.kind, saved: receipt.saved, locations: p,
  };
}

export const describeHost = plan => [
  plan.option === 'existing'
    ? 'Browser profile: ' + plan.profile + ' (existing, at ' + plan.userDataDir + (plan.profileDirectory !== undefined ? ', folder ' + plan.profileDirectory : '') + ')'
    : 'Browser profile: clawser (new and empty, at ' + plan.userDataDir + ')',
  'Display: :' + plan.display,
  'Browser: ' + plan.browser.path,
  'Public tunnel: ' + (plan.settings.effective.tunnel === 'always' ? 'always on; the viewer answers only while a link is open' + (plan.settings.effective.tunnelIdleMinutes !== HOST_SETTING_DEFAULTS.tunnelIdleMinutes ? ` (--tunnel-idle-minutes ${plan.settings.effective.tunnelIdleMinutes} applies only with --tunnel on-demand)` : '') : `on demand, stops ${plan.settings.effective.tunnelIdleMinutes} minute${plan.settings.effective.tunnelIdleMinutes === 1 ? '' : 's'} after the last handoff`),
  ...plan.takeover.map(item => 'Take over ' + item.unit + ' (its unit file is backed up first)'),
  ...plan.stop.filter(item => item.replaced).map(item => 'Stop ' + item.unit + ' again (Clawser replaced it)'),
  ...plan.stop.filter(item => item.kind === 'close-browser').map(item => 'Close the browser running in your desktop session (pid ' + item.pid + ')'),
  ...!plan.cookies?.migrate ? [] : plan.cookies.resumeFrom ? ['Move the cookies an earlier setup run saved into the new browser'] : ['Move ' + plan.cookies.count + ' keyring-encrypted cookies into the new browser'],
  ...plan.stop.filter(item => item.kind === 'unit' && !item.replaced).map(item => 'Stop the Docker-era controller ' + item.unit),
  ...plan.writes.map(item => 'Write ' + (item.unit ?? item.path)),
  ...plan.start.map(name => 'Start ' + name),
  ...plan.restart.map(name => 'Restart ' + name),
  'Default browser profile: ' + (plan.option === 'existing' && plan.previousDefaultProfile === plan.profile ? plan.profile + ' (unchanged)' : (plan.previousDefaultProfile ?? 'none') + ' → ' + plan.profile),
  ...(plan.dockerLeftovers ?? []).map(command => 'Run yourself afterwards: ' + command),
  ...plan.warnings.map(text => 'Warning: ' + text),
];

export function assertHealth(health, cdpPort, profile) {
  if (health?.ready !== true || health.recoveryRequired === true || health.profile !== profile || health.cdpUrl !== cdpUrlFor(cdpPort)) throw new Error('Controller health or profile identity is not ready; inspect its user-service journal before retrying');
}

// openboxGenerator is recorded only once the window manager has restarted on the new rc.xml (see applyHost).
const record = (saved, file, digest) => { if (file.unit) saved.units[file.unit] = digest; else if (file.key) saved[file.key] = digest; };
const save = (saved, p, d, h) => h.atomicPrivate(p.marker, json(saved), d);

const browserRecord = plan => ({ path: plan.browser.path, existingArgs: plan.browser.existingArgs, env: plan.browser.env });
const settingsRecord = plan => Object.keys(plan.settings.saved).length ? { settings: plan.settings.saved } : {};

function receiptFor(plan, o, d, extra) {
  const p = plan.locations;
  return { identity, uid: d.uid, option: plan.option, profile: plan.profile, cdpPort: plan.cdpPort, port: plan.port, display: plan.display,
    stateDir: o.stateDir, packageDir: d.packageDir, execPath: d.execPath, unitDir: p.unitDir, userDataDir: plan.userDataDir,
    ...plan.profileDirectory !== undefined ? { profileDirectory: plan.profileDirectory } : {},
    browser: browserRecord(plan), previousDefaultProfile: plan.previousDefaultProfile, units: {}, replaced: [], ...settingsRecord(plan), ...extra,
    ...o.pendingInertDesktop ? { pendingInertDesktop: true } : {} };
}

async function privateDir(path, d, h) {
  await h.noSymlinks(path, d);
  if (await h.stat(path, d)) await h.privatePath(path, 'directory', d);
  else await d.fs.mkdir(path, { mode: 0o700 });
}

export async function applyHost(plan, o, d, h) {
  const p = plan.locations, v1 = plan.receipt === 'v1' ? plan.saved : undefined, existing = plan.option === 'existing';
  let saved = plan.receipt === 'v2' ? structuredClone(plan.saved) : undefined;
  if (plan.receipt === 'none') {
    await d.fs.mkdir(dirname(o.stateDir), { recursive: true, mode: 0o700 });
    await h.noSymlinks(o.stateDir, d);
    // Never adopt an unowned directory that appeared after planning.
    await d.fs.mkdir(o.stateDir, { mode: 0o700 });
    await h.privatePath(o.stateDir, 'directory', d);
    saved = receiptFor(plan, o, d, { ownerId: randomUUID() });
    await d.fs.writeFile(p.marker, json(saved), { flag: 'wx', mode: 0o600 });
  }
  const lock = join(o.stateDir, 'setup.lock');
  try { await d.fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Clawser setup is already locked; inspect the existing setup process before retrying'); throw error; }
  const after = { stopped: [], closed: false };
  try {
    // A desktop-session browser and units Clawser replaced stop later, after every write, in takeOver.
    for (const item of plan.stop.filter(item => item.kind === 'unit' && !item.replaced)) {
      await d.run('systemctl', ['--user', 'stop', item.unit]);
      await d.run('systemctl', ['--user', 'disable', item.unit]);
    }
    // The v1 digests carry over so a crash before the rewrite still finds these files owned.
    if (v1) {
      saved = receiptFor(plan, o, d, { ownerId: v1.ownerId, assetsDigest: v1.assetsDigest, configDigest: v1.configDigest, units: v1.serviceDigest ? { [p.names.controller]: v1.serviceDigest } : {}, convertedFrom: plan.convertedFrom });
      await save(saved, p, d, h);
    } else if (plan.receipt === 'v2') {
      Object.assign(saved, { packageDir: d.packageDir, execPath: d.execPath, browser: browserRecord(plan) });
      delete saved.settings; Object.assign(saved, settingsRecord(plan));
      if (!same(saved, plan.saved)) await save(saved, p, d, h);
    }
    // Saved cookies nobody will import are plaintext; they go before anything stops.
    await removeCookies(plan.staleCookies, d, plan.warnings);
    // Option B runs the person's own profile folder. Clawser creates none.
    for (const path of [p.state, p.runtime, p.vncDir, dirname(p.binary), dirname(p.assets), dirname(p.openboxConfig), ...existing ? [] : [dirname(p.profileDir), p.profileDir]]) await privateDir(path, d, h);
    const { record: hostDeps, warnings } = await resolver(d).install(plan.hostDeps, d, { previous: saved.hostDeps });
    plan.warnings.push(...warnings ?? []);
    // Re-planning without a window manager here would apply a plan nobody was shown.
    if (plan.units[p.names.windowManager] && !hostDeps.binaries?.openbox) throw new Error('openbox is installed but fails to start; repair or remove it, then rerun setup');
    if (!same(hostDeps, saved.hostDeps)) { saved.hostDeps = hostDeps; await save(saved, p, d, h); }
    await h.assets(p, saved, d);
    let unitsWritten = false;
    for (const file of plan.files) {
      if (file.state === 'current') {
        if (file.text !== undefined && file.recorded !== sha256(file.text)) { record(saved, file, sha256(file.text)); await save(saved, p, d, h); }
        continue;
      }
      if (file.kind === 'launchers') { await writeLaunchers(file.path, d, h); continue; }
      if (file.kind === 'xauthority') {
        await h.noSymlinks(file.path, d);
        await d.fs.writeFile(file.path, xauthorityEntry(plan.display, (d.randomBytes ?? randomBytes)(16)), { flag: 'wx', mode: 0o600 });
        continue;
      }
      if (file.text === undefined) await d.run(plan.hostDeps.binaries.python3.path, [p.openboxScript, plan.openboxSource, file.path]);
      else {
        if (file.unit && !unitsWritten) { await h.noSymlinks(p.unitDir, d); await d.fs.mkdir(p.unitDir, { recursive: true, mode: 0o700 }); }
        await h.atomicPrivate(file.path, file.text, d);
      }
      unitsWritten ||= Boolean(file.unit);
      record(saved, file, file.text === undefined ? sha256(await d.fs.readFile(file.path)) : sha256(file.text));
      await save(saved, p, d, h);
    }
    if (unitsWritten) await d.run('systemctl', ['--user', 'daemon-reload']);
    // Every write lands before anything of the person's stops. A failed write never leaves them without a browser.
    const exported = existing ? await takeOver({ plan, saved, stateDir: o.stateDir, save: () => save(saved, p, d, h), after }, d, h) : undefined;
    for (const name of ROLES.map(role => p.names[role])) {
      if (plan.start.includes(name)) await d.run('systemctl', ['--user', 'enable', '--now', name]);
      else if (plan.restart.includes(name)) await d.run('systemctl', ['--user', 'restart', name]);
      else continue;
      // Until this restart succeeds the running openbox still has the old config, so a rerun must plan it again.
      if (name === p.names.windowManager && saved.openboxGenerator !== OPENBOX_GENERATOR) { saved.openboxGenerator = OPENBOX_GENERATOR; await save(saved, p, d, h); }
    }
    let healthError;
    for (let attempt = 0; attempt < 120; attempt++) {
      try { assertHealth(await d.controllerHealth(p.socket), plan.cdpPort, plan.profile); healthError = undefined; break; }
      catch (error) { healthError = error; if (attempt !== 119) await d.sleep(250); }
    }
    if (healthError) throw healthError;
    if (exported) { saved.cookieMigration = plan.cookieMigration = await moveCookies(plan, exported, after, d); await save(saved, p, d, h); }
    // Re-read immediately before the validated merge so concurrent config edits are preserved.
    const patch = await hostConfigPatch(o, p, saved, d, h, { convertingFrom: plan.convertedFrom, cdpPort: plan.cdpPort, profile: plan.profile, option: plan.option });
    const intended = { browser: await h.configSection('browser', d), plugins: await h.configSection('plugins', d) };
    const expected = await captureSetupActivation(intended, patch, d);
    await d.run('openclaw', ['config', 'patch', '--stdin'], { input: JSON.stringify(patch) + '\n' });
    if (saved.pendingInertDesktop || saved.convertedFrom) { delete saved.pendingInertDesktop; delete saved.convertedFrom; await save(saved, p, d, h); }
    await h.reloadPlugin(d);
    return await waitForSetupActivation(expected, d, async () => assertHealth(await d.controllerHealth(p.socket), plan.cdpPort, plan.profile));
  } catch (error) { throw afterTakeover(error, after); }
  finally { await d.fs.rm(lock, { recursive: true }); }
}
