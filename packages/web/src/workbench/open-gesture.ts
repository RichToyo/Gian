/**
 * How somebody opens something, the same everywhere and like in a browser
 * (v0.8.4). It always has a tab of its own. A click shows it; a ⌘-click (Ctrl on
 * other systems), a middle click and "Open in new tab" in a menu let it wait
 * behind the tab in front; a row dragged onto the row of tabs says where it goes.
 *
 * A component that opens something only says what to open. The window notes how
 * it was clicked while the click runs, and `ide.open` asks here (`openHow`).
 * An element with OPENS also takes a middle click and can be dragged; both end
 * in its own click, so there is one way to open it.
 */
import type { DragEvent } from 'react';
import type { RowPlace } from './guest-tab.js';

export interface OpenHow {
  /** It waits behind the tab in front, as in a browser. */
  background?: boolean;
  /** Where in the row of tabs it was dropped. */
  target?: { paneId: string };
  index?: number;
  /** The app does it, not somebody's click. */
  byItself?: true;
}

/** For the element whose click opens something in a tab. */
export const OPENS = { 'data-opens': 'tab', draggable: true } as const;
const OPENS_SELECTOR = '[data-opens]';

const BEHIND: OpenHow = { background: true };
const PLAIN: OpenHow = {};
const isMac = /mac/i.test(typeof navigator === 'undefined' ? '' : navigator.platform);

let how: OpenHow = PLAIN;
/** What the click that runs now asks for. */
export const openHow = (): OpenHow => how;
/** The place in the row of tabs where it was dropped. */
export const droppedAt = ({ target, index }: OpenHow = how): RowPlace | undefined => (target && index !== undefined ? { paneId: target.paneId, index } : undefined);

function during(next: OpenHow, run: () => void): void {
  const before = how;
  how = next;
  try { run(); } finally { how = before; }
}

/** Runs `open` as "Open in new tab". */
export const asNewTab = (open: () => void): void => during(BEHIND, open);

const pressed = (event: MouseEvent | KeyboardEvent) => (isMac ? event.metaKey : event.ctrlKey || event.metaKey) && !event.altKey;

// ── dragging a row to the tabs ──

let dragged: HTMLElement | null = null;

/** The place on disk of the file that is dragged: a row says it with
 *  `data-file-path`, from the folder in `data-files-root` around it. */
export function draggedFile(): string | null {
  const path = dragged?.dataset.filePath;
  if (!path) return null;
  const root = dragged!.closest<HTMLElement>('[data-files-root]')?.dataset.filesRoot;
  return path.startsWith('/') ? path : root ? `${root.replace(/\/+$/, '')}/${path}` : null;
}

/** Lets the row of tabs take the drag. */
export function allowOpenDrop(event: DragEvent): boolean {
  if (!dragged) return false;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  return true;
}

/** Opens what was dropped at `index`, in front. */
export function dropOpen(event: DragEvent, paneId: string, index: number): void {
  const row = dragged;
  if (!row) return;
  event.preventDefault();
  dragged = null;
  during({ target: { paneId }, index }, () => row.click());
}

const NOTED = ['pointerdown', 'click', 'keydown'] as const;

/** Watches the clicks and drags of a window. Returns the way to stop. */
export function watchOpenGestures(target: Window): () => void {
  // Some lists open on the press or with Enter, so those count too.
  // `row.click()` of a middle click or a drop carries no keys: `how` is set then.
  const note = (event: MouseEvent | KeyboardEvent) => {
    if ((event instanceof KeyboardEvent && event.key !== 'Enter') || (!event.isTrusted && how !== PLAIN)) return;
    how = pressed(event) || (event.type === 'pointerdown' && (event as MouseEvent).button === 1) ? BEHIND : PLAIN;
    if (how !== PLAIN) target.setTimeout(() => { if (how === BEHIND) how = PLAIN; });
  };
  const middle = (event: MouseEvent) => (event.button === 1 && event.target instanceof Element ? event.target.closest<HTMLElement>(OPENS_SELECTOR) : null);
  // A middle press would start Chromium's autoscroll.
  const onDown = (event: MouseEvent) => { if (middle(event)) event.preventDefault(); };
  const onAux = (event: MouseEvent) => {
    const row = middle(event);
    if (!row) return;
    event.preventDefault();
    asNewTab(() => row.click());
  };
  const onDragStart = (event: globalThis.DragEvent) => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(OPENS_SELECTOR) : null;
    if (!row || !event.dataTransfer) return;
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('application/x-gian-open', '');
    dragged = row;
  };
  const onDragEnd = () => { dragged = null; };
  for (const name of NOTED) target.addEventListener(name, note, true);
  target.addEventListener('mousedown', onDown, true);
  target.addEventListener('auxclick', onAux, true);
  target.addEventListener('dragstart', onDragStart, true);
  target.addEventListener('dragend', onDragEnd, true);
  return () => {
    for (const name of NOTED) target.removeEventListener(name, note, true);
    target.removeEventListener('mousedown', onDown, true);
    target.removeEventListener('auxclick', onAux, true);
    target.removeEventListener('dragstart', onDragStart, true);
    target.removeEventListener('dragend', onDragEnd, true);
    dragged = null;
    how = PLAIN;
  };
}
