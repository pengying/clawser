import { CdpConnection, validateCdpUrl } from './cdp.mjs';

const MODES = new Set(['text', 'decimal', 'numeric', 'tel', 'search', 'email', 'url']);
const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);

// Runs in an isolated world. It returns the kind of the focused element only, never its value, name or position.
function focusProbe(modes, textTypes) {
  let node = document.activeElement;
  for (let depth = 0; depth < 16 && node; depth++) {
    if (node.shadowRoot?.activeElement) { node = node.shadowRoot.activeElement; continue; }
    let inner;
    try { inner = node.contentDocument?.activeElement; } catch {}
    if (inner) { node = inner; continue; }
    break;
  }
  const frame = node?.tagName === 'IFRAME' || node?.tagName === 'FRAME';
  const editable = !!node && !node.disabled && !node.readOnly && (node.tagName === 'TEXTAREA' ||
    node.tagName === 'INPUT' && textTypes.includes(node.type) || node.isContentEditable);
  const inputMode = !editable ? undefined : modes.includes(node.inputMode) ? node.inputMode
    : node.type === 'number' ? 'decimal' : modes.includes(node.type) ? node.type : 'text';
  // Whether any text is selected, as a yes or no. Chrome never copies from a password field.
  let selected = false;
  const field = node?.tagName === 'INPUT' || node?.tagName === 'TEXTAREA';
  if (field && node.type === 'password') selected = false;
  else if (field && node.selectionStart !== null) selected = node.selectionStart !== node.selectionEnd;
  else {
    const selection = (node?.ownerDocument || document).getSelection();
    selected = !!selection && selection.rangeCount > 0 && !selection.isCollapsed;
  }
  return { visible: document.visibilityState === 'visible', focused: document.hasFocus(), frame,
    ...(editable ? { inputMode, multiline: node.tagName === 'TEXTAREA' || node.isContentEditable } : {}),
    ...(selected ? { selected: true } : {}) };
}
const EXPRESSION = '(' + focusProbe + ')(' + JSON.stringify([...MODES]) + ',' + JSON.stringify([...TEXT_TYPES]) + ')';

async function inspect(target, origin, deadline) {
  const endpoint = new URL(target.webSocketDebuggerUrl);
  if (endpoint.protocol !== 'ws:' || endpoint.host !== new URL(origin).host || endpoint.username || endpoint.password) return undefined;
  const page = new CdpConnection({ commandTimeoutMs: Math.max(100, deadline - Date.now()) });
  try {
    await page.connect(endpoint.href);
    const probe = async frameId => {
      try {
        const world = await page.send('Page.createIsolatedWorld', { frameId, worldName: 'clawser-focus' });
        const reply = await page.send('Runtime.evaluate', { expression: EXPRESSION, contextId: world.executionContextId, returnByValue: true });
        return reply.exceptionDetails ? undefined : reply.result?.value;
      } catch { return undefined; }
    };
    let node = (await page.send('Page.getFrameTree')).frameTree;
    const top = await probe(node.frame.id);
    if (!top) return undefined;
    // A cross-origin frame on the same site (payments.google.com inside play.google.com) runs in this target's
    // process, so it has no target of its own and the page cannot read into it. Follow the focused frame down
    // this target's frame tree: only frames on the focus path report document.hasFocus(). Frames in another
    // process are not in this tree; they are separate iframe targets.
    // Anything it cannot read (a failed frame, more frames than it checks, a deeper chain, the deadline) makes the
    // answer unknown rather than none, so a keyboard is never closed on a guess.
    let state = top, unreadable = false;
    const deeper = () => state.focused && state.frame && !state.inputMode && node.childFrames?.length > 0;
    for (let depth = 0; deeper(); depth++) {
      if (depth >= 8 || Date.now() >= deadline) { unreadable = true; break; }
      const children = node.childFrames.slice(0, 32);
      const states = await Promise.all(children.map(child => probe(child.frame.id)));
      const index = states.findIndex(child => child?.focused);
      if (index < 0) { unreadable = states.some(child => !child) || node.childFrames.length > children.length; break; }
      node = children[index]; state = states[index];
    }
    if (state === top) return unreadable ? { ...top, unreadable } : top;
    const { visible, focused } = top;
    return { ...state, visible, focused, ...(unreadable ? { unreadable } : {}) };
  } catch { return undefined; } finally { page.close(); }
}

const selection = state => state.selected ? { selected: true } : {};
const answer = state => state.inputMode
  ? { kind: 'editable', inputMode: state.inputMode, multiline: state.multiline, ...selection(state) }
  : { kind: 'none', ...selection(state) };

// Answers two questions for the viewer: does the agent's browser have a text field focused, and which keyboard fits it,
// and is any text selected that Copy could take.
// unknown means it could not tell, for example while a JavaScript dialog blocks the page.
export async function readFocus(runtime, { timeoutMs = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let targets;
  try {
    const origin = validateCdpUrl(runtime.cdpUrl).origin;
    const tabs = await runtime.tabs();
    if (!Array.isArray(tabs) || tabs.length > 1000) return { kind: 'unknown' };
    targets = tabs.filter(tab => (tab?.type === 'page' || tab?.type === 'iframe') && typeof tab.webSocketDebuggerUrl === 'string' &&
      !String(tab.url || '').startsWith('chrome://')).slice(0, 32).map(tab => ({ tab, origin }));
  } catch { return { kind: 'unknown' }; }
  const pages = targets.filter(({ tab }) => tab.type === 'page');
  if (!pages.length) return { kind: 'none' };
  const states = await Promise.all(targets.map(({ tab, origin }) => inspect(tab, origin, deadline)));
  const byId = new Map(targets.map(({ tab }, index) => [tab.id, states[index]]));
  const shown = pages.map(({ tab }) => ({ tab, state: byId.get(tab.id) })).filter(({ state }) => state?.visible);
  if (!shown.length) return { kind: pages.some(({ tab }) => !byId.get(tab.id)) ? 'unknown' : 'none' };
  const front = shown.find(({ state }) => state.focused) || shown[0];
  if (!front.state.focused) return { kind: 'browser-ui' };
  if (front.state.inputMode || !front.state.frame) return answer(front.state);
  // A cross-site frame runs as its own target. Its document has focus when one of its fields does.
  const frames = targets.filter(({ tab }) => tab.type === 'iframe').map(({ tab }) => byId.get(tab.id));
  const inner = frames.find(state => state?.focused && (state.inputMode || state.selected));
  if (inner) return answer(inner);
  // Focus that ends on a plain element inside a cross-site frame is a sure none, whatever else could not be read.
  const settled = frames.find(state => state?.focused && !state.frame && !state.unreadable);
  if (settled) return answer(settled);
  return { kind: front.state.unreadable || frames.some(state => !state || state.unreadable) ? 'unknown' : 'none' };
}
