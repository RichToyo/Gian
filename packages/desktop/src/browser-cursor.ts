import type { WebContents } from 'electron';
import { BROWSER_ACTIVITY_TTL_MS } from './browser-domain.js';

type CursorAction = 'browser.click' | 'browser.fill' | 'browser.press' | 'browser.scroll';
type CursorTarget = { x: number; y: number; width?: number; height?: number };
type CursorCommand =
  | { kind: 'listen'; action: CursorAction }
  | { kind: 'show'; action: CursorAction; target?: CursorTarget }
  | { kind: 'finish'; success: boolean }
  | { kind: 'clear' };

// Runs entirely in the page. Never send identifiers, keys, field values or
// other tool input into this world. Only viewport geometry crosses the boundary.
const cursorScript = String.raw`(command, ttl) => {
  const key = Symbol.for('gian.browser.cursor');
  if (document[key]) {
    document[key](command);
    return;
  }

  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-gian-agent-overlay', 'true');
  host.inert = true;
  const root = host.attachShadow({ mode: 'closed' });
  const style = host.style;
  style.setProperty('all', 'initial', 'important');
  style.setProperty('position', 'fixed', 'important');
  style.setProperty('inset', '0', 'important');
  style.setProperty('overflow', 'hidden', 'important');
  style.setProperty('z-index', '2147483647', 'important');
  style.setProperty('pointer-events', 'none', 'important');

  function layer(properties) {
    const node = document.createElement('div');
    Object.assign(node.style, {
      position: 'absolute', top: '0', left: '0', pointerEvents: 'none',
      boxSizing: 'border-box', opacity: '0'
    }, properties);
    root.append(node);
    return node;
  }
  const pointer = layer({
    width: '18px', height: '23px', background: '#6366f1',
    clipPath: 'polygon(0 0, 100% 63%, 58% 65%, 78% 93%, 58% 100%, 37% 70%, 4% 96%)',
    transform: 'translate(50vw, 50vh)', transition: 'transform 165ms cubic-bezier(.2,.8,.2,1)'
  });
  const ring = layer({ width: '36px', height: '36px', border: '2px solid #818cf8', borderRadius: '50%' });
  const box = layer({ border: '2px solid #818cf8', borderRadius: '5px', background: 'rgba(99,102,241,.08)' });
  let listeners, timer, action, shown, fade;
  function stopListening() {
    listeners?.abort();
    listeners = undefined;
  }
  function clear() {
    stopListening();
    clearTimeout(timer);
    window.removeEventListener('pagehide', clear);
    host.remove();
    delete document[key];
    for (const node of [pointer, ring, box]) {
      for (const animation of node.getAnimations()) animation.cancel();
    }
  }
  function center(element) {
    if (!element || element === document.body || element === document.documentElement) {
      return { x: innerWidth / 2, y: innerHeight / 2 };
    }
    const { left, top, width, height } = element.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2, width, height };
  }
  function show({ x, y, width, height }) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    shown = true;
    if (!host.isConnected) {
      document.documentElement.append(host);
      pointer.getBoundingClientRect(); // Commit the starting point before the first transition.
    }
    pointer.style.opacity = '1';
    pointer.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    if (action === 'browser.fill' && width && height) {
      Object.assign(box.style, {
        left: x - width / 2 + 'px', top: y - height / 2 + 'px',
        width: width + 'px', height: height + 'px'
      });
      box.animate([{ opacity: 1 }, { opacity: 0 }], 700);
    } else {
      ring.style.left = x - 18 + 'px';
      ring.style.top = y - 18 + 'px';
      const click = action === 'browser.click';
      ring.animate([
        { opacity: .95, transform: 'scale(.25)' },
        { opacity: 0, transform: click ? 'scale(1.6)' : 'scale(.8)' }
      ], { delay: 100, duration: click ? 450 : 300, easing: 'ease-out' });
    }
  }
  function capture(event) {
    if (action === 'browser.click' && !shown && (event.type === 'mousedown' || event.type === 'click')) {
      show({ x: event.clientX, y: event.clientY });
    } else if ((action === 'browser.press' || action === 'browser.fill') && event.type === 'focusin') {
      show(center(event.target));
    } else if (action === 'browser.scroll' && event.type === 'wheel') {
      show({ x: event.clientX, y: event.clientY });
    }
  }
  function update(next) {
    stopListening();
    clearTimeout(timer);
    if (next.kind === 'clear') return clear();
    if (next.kind === 'finish') {
      // An already focused input or a programmatic scroll may dispatch no event.
      if (next.success && !shown && action !== 'browser.click') {
        show(center(action === 'browser.scroll' ? null : document.activeElement));
      }
      if (!shown) return clear();
      pointer.style.opacity = '0';
      fade = pointer.animate([{ opacity: 1 }, { opacity: 0 }], { delay: 600, duration: 250, fill: 'backwards' });
      timer = setTimeout(clear, 850);
      return;
    }
    action = next.action;
    shown = false;
    timer = setTimeout(clear, ttl);
    fade?.cancel();
    if (next.kind === 'show') {
      show(next.target || center(document.activeElement));
      update({ kind: 'finish', success: true });
    } else {
      listeners = new AbortController();
      for (const type of ['mousedown', 'click', 'focusin', 'wheel']) {
        window.addEventListener(type, capture, { capture: true, passive: true, signal: listeners.signal });
      }
    }
  }
  document[key] = update;
  window.addEventListener('pagehide', clear, { once: true });
  update(command);
}`;

const mounted = new WeakSet<WebContents>();

async function send(contents: WebContents, command: CursorCommand): Promise<void> {
  try {
    if (contents.isDestroyed()) return;
    const script = command.kind === 'clear' || command.kind === 'finish'
      ? `void document[Symbol.for('gian.browser.cursor')]?.(${JSON.stringify(command)})`
      : `(${cursorScript})(${JSON.stringify(command)}, ${BROWSER_ACTIVITY_TTL_MS})`;
    await contents.executeJavaScript(script);
  } catch {
    // Visual feedback is best effort, including during navigation and teardown.
  }
}

export async function clearBrowserCursor(contents?: WebContents): Promise<void> {
  if (contents && mounted.delete(contents)) await send(contents, { kind: 'clear' });
}

export async function showBrowserCursor(contents: WebContents, action: CursorAction, target?: CursorTarget): Promise<void> {
  mounted.add(contents);
  await send(contents, { kind: 'show', action, target });
}

export async function withBrowserCursor<T>(
  contents: WebContents, method: string, operation: () => Promise<T>,
): Promise<T> {
  if (method !== 'browser.click' && method !== 'browser.fill' && method !== 'browser.press' && method !== 'browser.scroll') {
    // Even a wildcard DOM query or a bounded AX traversal must see only the page.
    await clearBrowserCursor(contents);
    return operation();
  }
  mounted.add(contents);
  await send(contents, { kind: 'listen', action: method });
  let success = false;
  try {
    const result = await operation();
    success = true;
    return result;
  } finally {
    if (mounted.has(contents)) await send(contents, { kind: 'finish', success });
  }
}
