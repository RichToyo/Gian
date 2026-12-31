import type { Debugger, WebContents } from 'electron';
import type { GianBrowserBounds } from '@gian/shared';
import { withBackgroundViewport } from './browser-surface.js';

const ANSWER_LIMIT_MS = 250;
const RECHECKS = 5;
// A page that is busy with the input, or opened a dialog on it, holds back its
// answer.
const INPUT_LIMIT_MS = 1_000;

// Not mousedown: a page that cancels pointerdown, as many menus do, never gets one.
type InputEventName = 'pointerdown' | 'keydown';

function within<T>(operation: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation.catch(() => null),
    new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Chromium drops every press and key, without an error, until a document has
// painted once. A page that is not on screen has no size either, loses it
// again with each new document, and never paints by itself. Taking a picture
// paints it in every state, and the page notices nothing but its size.
export async function readyBrowserPage(
  cdp: Pick<Debugger, 'sendCommand'>, backgroundViewport?: GianBrowserBounds,
): Promise<void> {
  const { result } = await cdp.sendCommand('Runtime.evaluate', {
    expression: 'innerWidth > 0 && innerHeight > 0 && performance.getEntriesByName("first-paint").length > 0',
    returnByValue: true,
  });
  if (result?.value === true) return;
  const paint = () => cdp.sendCommand('Page.captureScreenshot', {
    format: 'jpeg', quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
  });
  await (backgroundViewport ? withBackgroundViewport(cdp, backgroundViewport, paint) : paint());
}

type Counts = Map<string, number | null>;

/** On screen, but behind other windows or in a window that is hidden: no frames, so a wheel event is never answered. */
export async function isHiddenPage(cdp: Pick<Debugger, 'sendCommand'>): Promise<boolean> {
  const { result } = await cdp.sendCommand('Runtime.evaluate', {
    expression: 'document.visibilityState === "hidden"', returnByValue: true,
  });
  return result?.value === true;
}

/** How often each document of the page got this event; null where a frame gives no answer. */
async function counts(contents: WebContents, event: InputEventName): Promise<Counts> {
  try {
    const frames = contents.isDestroyed() ? [] : contents.mainFrame.framesInSubtree;
    return new Map(await Promise.all(frames.map(async frame => {
      const id = `${frame.processId}:${frame.frameToken}`;
      const answer = await within(frame.executeJavaScript(
        `[performance.timeOrigin, performance.eventCounts.get('${event}') ?? 0]`,
      ), ANSWER_LIMIT_MS) as [number, number] | null;
      return answer ? [`${id}:${answer[0]}`, answer[1]] as const : [id, null] as const;
    })));
  } catch {
    return new Map(); // The page went away in this moment.
  }
}

// Chromium keeps this count itself, so the page needs no listener for it. A
// document that is gone or busy (the press navigated, closed the page or opened
// a dialog) got the event: only one that answers and counted nothing did not.
function missed(before: Counts, after: Counts): boolean {
  return before.size > 0
    && [...before].every(([page, count]) => count !== null && after.get(page) === count)
    && [...after].every(([page, count]) => before.has(page) || count === 0);
}

/**
 * Sends one press or key, once, and tells whether the page got it. A release
 * given with it goes out before anything is decided, so that no button stays
 * pressed in the page.
 */
export async function sendBrowserInput(
  contents: WebContents, event: InputEventName, ...steps: Array<() => Promise<unknown>>
): Promise<boolean> {
  const before = await counts(contents, event);
  let answered = true;
  for (const send of steps) {
    const sent = within(send().then(() => true), INPUT_LIMIT_MS);
    if (answered) answered = await sent === true;
  }
  for (let check = 0; check < RECHECKS; check += 1) {
    if (!missed(before, await counts(contents, event))) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

/** Gian uses some keys with Alt, Control or Command itself, so the page need not get those. */
export function takesKey(modifiers: unknown): boolean {
  return (Number(modifiers ?? 0) & 7) === 0;
}

export function inputNotReceived(event: InputEventName): string {
  return `The page did not receive the ${event === 'pointerdown' ? 'click' : 'key'}, so nothing happened there. Take a new snapshot before trying again.`;
}

/** Runs in the page, on the element: 'disabled', what lies over it at this point, or '' when a click there works. */
export const CLICK_BLOCKED_BY = `function(x, y) {
  if (this.matches?.(':disabled')) return 'disabled';
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return 'the edge of the page';
  for (let node = hit; node; node = node.parentNode ?? node.host) if (node === this) return '';
  if (hit.closest('label')?.control === this) return '';
  if (hit.contains(this) && getComputedStyle(this).pointerEvents === 'none') return '';
  return '<' + hit.localName + (hit.id ? ' id="' + hit.id + '"' : '') + '>';
}`;
