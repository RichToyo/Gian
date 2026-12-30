import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ComponentType, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, Search } from 'lucide-react';
import { comboMatches, comboOf, keyText, type KeyId } from '../shortcut-prefs.js';
import { cx } from './cx.js';
import { LiveInput, ofInputMethod } from './LiveInput.js';
import { letterKeys, type Letters } from './letters.js';
import { besideAt, dropAt, pageZoom, pointBox, windowSize, type Box } from './place.js';
import { tip, tipIfCut } from './tip.js';

/**
 * The one menu (v0.8.5): rows, tabs, messages and files on a right-click, every
 * button with a ⌄ or ⋯, and the pickers. One at a time, at the pointer or at
 * its button, inside the window. The keys are the Mac's: arrows, Home and End,
 * letters, Enter or Space, → and ← for a submenu, Esc. The focus goes back to
 * where it was.
 */
export interface MenuItem {
  kind?: 'item';
  id: string;
  label: string;
  /** A second, quiet line: the item is 52 px high then. */
  detail?: string;
  /** What has to be read to choose: the second line may be two. */
  wrap?: boolean;
  icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  /** A picture of its own instead, e.g. a tab's icon. */
  picture?: ReactNode;
  /** After the label, e.g. a tab's unread count. */
  marks?: ReactNode;
  /** The command's keys, on the right. They work while the menu is open. */
  shortcut?: KeyId;
  /** The filter finds the item by these too, e.g. a commit's whole id. */
  words?: string;
  /** Quiet words on the right, e.g. when a place was visited. */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** The tooltip, e.g. why the item is greyed. */
  tip?: string;
  /** A check on the right. */
  checked?: boolean;
  /** One of several (a model, a branch), not a switch. */
  radio?: boolean;
  /** It and what comes after it stay in view while the rest scrolls. */
  foot?: boolean;
  /** Stays open after it, e.g. zoom. */
  keepOpen?: boolean;
  /** Says this for a moment before the menu closes ("Copied"), unless
   *  `onSelect` came back with false. */
  done?: string;
  /** Opens a second menu beside this item. */
  submenu?: MenuEntry[];
  testId?: string;
  /** For the item's element, e.g. OPENS on what can open in its own tab. */
  attributes?: { [name: `data-${string}`]: string; draggable?: boolean };
  onSelect: () => unknown;
}
export type MenuEntry =
  | MenuItem
  | { kind: 'separator'; id: string }
  /** A quiet heading line ("Worker · Codex"). */
  | { kind: 'header'; id: string; label: string }
  /** Words that are no choice: nothing found, what went wrong. */
  | { kind: 'note'; id: string; label: string; danger?: boolean }
  /** A value to type (an agent's own option), with its name over it. */
  | { kind: 'field'; id: string; label: string; field: ReactNode };

export interface MenuOptions {
  /** The menu's name for a screen reader. */
  label?: string;
  /** Opened with the keyboard: the first item is already chosen. */
  first?: boolean;
  align?: 'start' | 'end';
  side?: 'below' | 'above';
  /** Beside the anchor instead of under it, ending with it (the account). */
  beside?: boolean;
  /** A field over the items that looks for them. */
  filter?: { placeholder: string; empty: string };
  /** The values of a field, one of them chosen (ui/Select.tsx): at least as
   *  wide as the field. */
  choices?: boolean;
  testId?: string;
}

/** How long the pointer rests on an item before its submenu opens. */
export const SUBMENU_DELAY = 120;
/** So long a pointer may take on its way over other items to an open submenu. */
export const SUBMENU_REACH = 300;
const DONE_TIME = 1200;

const isItem = (entry: MenuEntry): entry is MenuItem => entry.kind === undefined || entry.kind === 'item';

/** Drop separators at the ends and doubled ones (entries are often built
 *  conditionally). */
export function tidyEntries(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === 'separator' && (out.length === 0 || out[out.length - 1]!.kind === 'separator')) continue;
    out.push(entry);
  }
  while (out.length > 0 && out[out.length - 1]!.kind === 'separator') out.pop();
  return out;
}

/** Whether a move from `from` to `to` aims at the open submenu: inside the
 *  triangle from the pointer to the submenu's near edge. */
export function headsFor(from: { x: number; y: number }, to: { x: number; y: number }, box: Box): boolean {
  const near = box.left >= from.x ? box.left : box.right;
  const span = near - from.x;
  const way = (to.x - from.x) / span;
  if (span === 0 || way <= 0) return false;
  return to.y >= from.y + (box.top - from.y) * way && to.y <= from.y + (box.bottom - from.y) * way;
}

type Place = { point: { x: number; y: number } } | { anchor: Element } | { item: Element };

const boxOf = (place: Place): Box => ('point' in place ? pointBox(place.point.x, place.point.y) : ('anchor' in place ? place.anchor : place.item).getBoundingClientRect());

function Surface({ place, entries, onClose, onLeft, label, first = false, align = 'start', side = 'below', beside = false, filter, choices = false, testId, onOwner }: MenuOptions & {
  place: Place;
  entries: MenuEntry[];
  onClose: () => void;
  /** A submenu: ← goes back to the menu before it. */
  onLeft?: () => void;
  onOwner?: (menu: HTMLElement | null) => void;
}) {
  const id = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [doneId, setDoneId] = useState<string | null>(null);
  const [sub, setSub] = useState<{ id: string; item: HTMLElement; first: boolean } | null>(null);
  const subMenu = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const letters = useRef<Letters>(undefined);
  letters.current ??= letterKeys();
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const isSub = 'item' in place;

  const shown = useMemo<MenuEntry[]>(() => {
    const needle = query.trim().toLocaleLowerCase();
    const list = needle
      ? entries.filter(entry => !isItem(entry) || entry.foot || `${entry.label} ${entry.detail ?? ''} ${entry.words ?? ''}`.toLocaleLowerCase().includes(needle))
      : entries;
    const tidy = tidyEntries(list);
    return needle && !tidy.some(entry => isItem(entry) && !entry.foot) ? [{ kind: 'note', id: 'none', label: filter?.empty ?? '' }, ...tidy] : tidy;
  }, [entries, filter?.empty, query]);
  const items = shown.filter(isItem);
  const open = items.filter(item => !item.disabled);
  const [now, setNow] = useState<string | null>(() => (first ? open.find(item => item.radio && item.checked) ?? open[0] : undefined)?.id ?? null);
  // What was looked for is found: Enter takes the first.
  const at = items.findIndex(item => item.id === (now ?? (query ? open.find(entry => !entry.foot)?.id : null)));
  const pictures = shown.some(entry => isItem(entry) && (entry.icon || entry.picture !== undefined));
  const rowOf = (entryId: string) => [...menuRef.current?.querySelectorAll<HTMLElement>('[data-entry]') ?? []].find(row => row.dataset.entry === entryId) ?? null;

  useLayoutEffect(() => {
    const menu = menuRef.current!;
    const box = boxOf(place);
    const room = windowSize();
    if (choices) menu.style.minWidth = `${Math.min((box.right - box.left) / pageZoom(), room.width - 16)}px`;
    const size = { width: menu.offsetWidth * pageZoom(), height: menu.offsetHeight * pageZoom() };
    const to = isSub
      ? besideAt(box, size, room, { overlap: 2, top: box.top - parseFloat(getComputedStyle(menu).paddingTop || '0') })
      : beside
        ? besideAt({ ...box, right: box.right + 12, left: box.left - 12 }, size, room, { top: box.bottom - size.height })
        : dropAt(box, size, room, 'point' in place ? { gap: 0 } : { align, side });
    menu.style.left = `${to.left / pageZoom()}px`;
    menu.style.top = `${to.top / pageZoom()}px`;
    menu.style.visibility = '';
  }, [align, beside, choices, isSub, place, shown, side]);

  // A menu higher than the window scrolls: what is chosen now is in view.
  useLayoutEffect(() => {
    const menu = menuRef.current!;
    const list = menu.querySelector<HTMLElement>('.ui-menu-list')!;
    const checked = list.querySelector<HTMLElement>('[aria-checked="true"], [aria-selected="true"]');
    if (checked) list.scrollTop = checked.offsetTop - list.clientHeight / 2;
    if (!isSub || first) (fieldRef.current ?? menu).focus({ preventScroll: true });
    onOwner?.(menu);
    return () => { clearTimeout(timer.current); onOwner?.(null); };
    // Only once: the menu is new for every place it opens at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (entryId: string | null) => {
    setNow(entryId);
    if (entryId) rowOf(entryId)?.scrollIntoView?.({ block: 'nearest' });
  };
  const openSub = (item: MenuItem, chosen: boolean) => {
    const row = rowOf(item.id);
    if (row && !item.disabled) setSub({ id: item.id, item: row, first: chosen });
  };
  const pick = async (item: MenuItem, byKey: boolean) => {
    if (doneId) return;
    if (item.submenu) { openSub(item, byKey); return; }
    if (item.keepOpen) { item.onSelect(); return; }
    if (!item.done) { onClose(); item.onSelect(); return; }
    let went: unknown = false;
    try { went = await item.onSelect(); } catch { /* nothing was done */ }
    if (!menuRef.current) return;
    if (went === false) { onClose(); return; }
    setDoneId(item.id);
    timer.current = setTimeout(onClose, DONE_TIME);
  };

  const step = (delta: number, from = at) => {
    if (open.length === 0) return;
    let index = from < 0 && delta < 0 ? 0 : from;
    do index = (index + delta + items.length) % items.length; while (items[index]!.disabled);
    choose(items[index]!.id);
    setSub(null);
  };
  const letter = (key: string) => {
    const next = letters.current!.next(key, items, at);
    if (next) { choose(next.id); setSub(null); }
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    const item = items[at];
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    const typing = event.target === fieldRef.current;
    if (ofInputMethod(event)) return;
    // Typing a value is not walking the menu.
    if (!typing && event.target instanceof HTMLInputElement && event.key !== 'Escape' && event.key !== 'Tab') { event.stopPropagation(); return; }
    const keyed = open.find(entry => entry.shortcut && comboMatches(event.nativeEvent, comboOf(entry.shortcut)));
    if (event.key === 'Tab') { event.stopPropagation(); onClose(); return; }
    if (event.key === 'Escape') onClose();
    else if (event.key === 'ArrowDown') step(1);
    else if (event.key === 'ArrowUp') step(-1);
    else if (event.key === 'Home' && !typing) step(1, -1);
    else if (event.key === 'End' && !typing) step(-1, items.length);
    else if (event.key === 'ArrowRight' && item?.submenu) openSub(item, true);
    else if (event.key === 'ArrowLeft' && onLeft && !typing) onLeft();
    else if (event.key === 'Enter' || (event.key === ' ' && !typing && !letters.current!.spelling())) { if (item) void pick(item, true); }
    else if (keyed) void pick(keyed, true);
    else if (!plain) return;
    else if (typing || event.key.length !== 1) { event.stopPropagation(); return; }
    else letter(event.key);
    event.preventDefault();
    event.stopPropagation();
  };

  const settle = (item: MenuItem) => {
    choose(item.disabled ? null : item.id);
    clearTimeout(timer.current);
    if (sub && sub.id !== item.id) setSub(null);
    if (!menuRef.current?.contains(document.activeElement)) (fieldRef.current ?? menuRef.current)?.focus({ preventScroll: true });
    if (item.submenu && !item.disabled && sub?.id !== item.id) timer.current = setTimeout(openSub, SUBMENU_DELAY, item, false);
  };
  // Moves, not enters: the list scrolling under a resting pointer chooses nothing.
  const onMove = (event: ReactPointerEvent, item: MenuItem) => {
    const from = pointer.current;
    const to = { x: event.clientX, y: event.clientY };
    pointer.current = to;
    if (doneId || (item.id === now && (!item.submenu || sub?.id === item.id))) { if (sub?.id === item.id) clearTimeout(timer.current); return; }
    if (sub && item.id !== sub.id && from && subMenu.current && headsFor(from, to, subMenu.current.getBoundingClientRect())) {
      clearTimeout(timer.current);
      timer.current = setTimeout(settle, SUBMENU_REACH, item);
      return;
    }
    if (item.id !== now || !item.submenu) settle(item);
  };

  const row = (entry: MenuEntry) => {
    if (entry.kind === 'separator') return <div key={entry.id} className="ui-menu-sep" role="separator" />;
    if (entry.kind === 'field') return <label key={entry.id} className="ui-menu-field" data-testid={entry.id}><span className="ui-menu-head">{entry.label}</span>{entry.field}</label>;
    if (!isItem(entry)) {
      return <div key={entry.id} className={cx(entry.kind === 'header' ? 'ui-menu-head' : 'ui-menu-note', entry.kind === 'note' && entry.danger && 'is-danger')} role={entry.kind === 'note' ? 'status' : undefined}>{entry.label}</div>;
    }
    const Icon = entry.icon;
    const index = items.indexOf(entry);
    const done = doneId === entry.id;
    return (
      <button
        key={entry.id}
        id={`${id}-${index}`}
        type="button"
        tabIndex={-1}
        {...(choices
          ? { role: 'option', 'aria-selected': entry.checked ?? false }
          : { role: entry.radio ? 'menuitemradio' : entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox', 'aria-checked': entry.radio ? entry.checked ?? false : entry.checked })}
        aria-haspopup={entry.submenu ? 'menu' : undefined}
        aria-expanded={entry.submenu ? sub?.id === entry.id : undefined}
        data-entry={entry.id}
        data-testid={entry.testId ?? `ctx-${entry.id}`}
        className={cx('ui-menu-item', entry.detail && 'is-two', entry.wrap && 'is-long', entry.danger && 'is-danger', index === at && 'is-now')}
        disabled={entry.disabled}
        {...entry.attributes}
        {...(entry.tip ? tip(entry.tip) : tipIfCut(entry.detail ? `${entry.label}\n${entry.detail}` : entry.label))}
        onPointerMove={event => onMove(event, entry)}
        onClick={() => void pick(entry, false)}
      >
        {pictures && <span className={cx('ui-menu-picture', entry.detail && entry.picture !== undefined && 'is-face')} aria-hidden>{done ? <Check size={18} /> : Icon ? <Icon size={18} aria-hidden /> : entry.picture}</span>}
        <span className="ui-menu-words">
          <span className="ui-menu-label" role={done ? 'status' : undefined}>{done ? entry.done : entry.label}</span>
          {entry.detail && <span className="ui-menu-detail">{entry.detail}</span>}
        </span>
        {entry.marks}
        {entry.hint && <span className="ui-menu-hint">{entry.hint}</span>}
        {entry.shortcut && keyText(entry.shortcut) && <kbd className="ui-menu-hint">{keyText(entry.shortcut)}</kbd>}
        {entry.checked && <Check className="ui-menu-check" size={16} aria-hidden />}
        {entry.submenu && <ChevronRight className="ui-menu-more" size={16} aria-hidden />}
      </button>
    );
  };
  const footItem = shown.findIndex(entry => isItem(entry) && entry.foot);
  // Its separator goes with it.
  const footAt = footItem < 0 ? shown.length : footItem - (shown[footItem - 1]?.kind === 'separator' ? 1 : 0);
  const subItem = sub && items.find(item => item.id === sub.id);
  return (
    <>
      <div
        ref={menuRef}
        className={cx('ui-menu', pictures && 'has-pictures', isSub && 'is-sub', !isSub && 'anchor' in place && place.anchor.closest('[data-menus="wide"]') && 'is-wide')}
        role={filter ? 'dialog' : choices ? 'listbox' : 'menu'}
        tabIndex={-1}
        aria-label={label}
        aria-activedescendant={!filter && at >= 0 ? `${id}-${at}` : undefined}
        data-ui-menu
        data-tip-side="right"
        data-testid={testId ?? (isSub ? 'context-submenu' : 'context-menu')}
        style={{ left: 0, top: 0, visibility: 'hidden' }}
        onKeyDown={onKeyDown}
        onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
        onPointerDown={event => event.stopPropagation()}
        onMouseDown={event => { event.stopPropagation(); if (!(event.target instanceof HTMLInputElement) && !(event.target as Element).closest('[draggable="true"]')) event.preventDefault(); }}
        onDoubleClick={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
        onPointerEnter={() => { if (isSub) menuRef.current?.focus({ preventScroll: true }); }}
        onPointerLeave={() => { pointer.current = null; if (!sub) { clearTimeout(timer.current); if (!filter) setNow(null); } }}
      >
        {filter && (
          <label className="ui-menu-filter">
            <Search aria-hidden />
            <LiveInput
              ref={fieldRef}
              value={query}
              placeholder={filter.placeholder}
              aria-label={filter.placeholder}
              aria-controls={`${id}-list`}
              aria-activedescendant={at >= 0 ? `${id}-${at}` : undefined}
              spellCheck={false}
              onValueChange={words => { setQuery(words); setNow(null); }}
            />
          </label>
        )}
        <div className="ui-menu-list" id={`${id}-list`} role={!filter ? 'presentation' : choices ? 'listbox' : 'menu'} aria-label={filter ? label : undefined}>
          {shown.slice(0, footAt).map(row)}
        </div>
        {footAt < shown.length && <div className="ui-menu-foot">{shown.slice(footAt).map(row)}</div>}
      </div>
      {sub && subItem?.submenu && (
        <Surface
          key={`${sub.id}-${sub.first}`}
          place={{ item: sub.item }}
          entries={subItem.submenu}
          first={sub.first}
          label={subItem.label}
          onClose={onClose}
          onLeft={() => { setSub(null); menuRef.current?.focus({ preventScroll: true }); }}
          onOwner={menu => { subMenu.current = menu; }}
        />
      )}
    </>
  );
}

/** An open menu with everything that ends it: Esc, a click elsewhere,
 *  scrolling what it stands on, the window's size and focus. */
function OpenMenu({ place, onClose: onGone, ...rest }: MenuOptions & { place: Place; entries: MenuEntry[]; onClose: () => void }) {
  // Where the focus goes when the menu still has it at the end.
  const [from] = useState(() => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null));
  const gone = useRef(onGone);
  gone.current = onGone;
  const onClose = useCallback(() => {
    const focused = document.activeElement;
    if ((!focused || focused === document.body || focused.closest('[data-ui-menu]')) && from?.isConnected) from.focus({ preventScroll: true });
    gone.current();
  }, [from]);
  const anchor = 'anchor' in place ? place.anchor : null;

  useEffect(() => {
    if (!anchor) return;
    const stood = anchor.getBoundingClientRect();
    // A button says itself that its menu is open; what a menu is about is marked.
    const says = anchor.hasAttribute('aria-haspopup');
    if (says) anchor.setAttribute('aria-expanded', 'true');
    else anchor.classList.add('ctx-on');
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('[data-ui-menu]')) return;
      const stands = anchor.getBoundingClientRect();
      if (!anchor.isConnected || Math.abs(stands.top - stood.top) > 1 || Math.abs(stands.left - stood.left) > 1) onClose();
    };
    window.addEventListener('scroll', onScroll, true);
    return () => {
      if (says) anchor.setAttribute('aria-expanded', 'false');
      else anchor.classList.remove('ctx-on');
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchor, onClose]);

  useEffect(() => {
    const opened = performance.now();
    const outside = (event: Event) => !(event.target instanceof Element) || !event.target.closest('[data-ui-menu]');
    const onDown = (event: Event) => {
      // Its own button closes it with the click (or opens it again, elsewhere).
      if (outside(event) && !(event.type === 'pointerdown' && anchor?.contains(event.target as Node))) onClose();
    };
    const onClick = (event: Event) => { if (event.timeStamp > opened && outside(event)) onClose(); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('contextmenu', onDown, true);
    document.addEventListener('wheel', onDown, { capture: true, passive: true });
    document.addEventListener('click', onClick);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('contextmenu', onDown, true);
      document.removeEventListener('wheel', onDown, true);
      document.removeEventListener('click', onClick);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [anchor, onClose]);

  return createPortal(<Surface place={place} onClose={onClose} {...rest} />, document.body);
}

/** A menu whose entries change while it is open. Open while `anchor` is set:
 *  `onClick={event => setAnchor(open => (open ? null : event.currentTarget))}`. */
export function Menu({ anchor, ...rest }: MenuOptions & { anchor: Element | null; entries: MenuEntry[]; onClose: () => void }) {
  const place = useMemo(() => (anchor ? { anchor } : null), [anchor]);
  return place && <OpenMenu key="menu" place={place} {...rest} />;
}

/** A button and its menu, which is built anew with every render: the entries
 *  can change while it is open. `button` goes on the button, `menu` beside it. */
export function useMenuButton(entries: () => MenuEntry[], options: MenuOptions = {}) {
  const [at, setAt] = useState<{ anchor: Element; first: boolean } | null>(null);
  const button = {
    'aria-haspopup': 'menu' as const,
    'aria-expanded': at !== null,
    onClick: (event: ReactMouseEvent) => {
      const anchor = event.currentTarget;
      const first = event.detail === 0;
      setAt(open => (open ? null : { anchor, first }));
    },
  };
  const close = useCallback(() => setAt(null), []);
  return { open: at !== null, close, button, menu: at && <Built {...options} first={at.first || options.first} anchor={at.anchor} build={entries} onClose={close} /> };
}

/** Asks for the entries when it draws them, so they may use what the component
 *  works out after the hook. */
function Built({ build, ...rest }: MenuOptions & { anchor: Element; build: () => MenuEntry[]; onClose: () => void }) {
  const entries = build();
  return entries.length > 0 ? <Menu {...rest} entries={entries} /> : null;
}

interface Request extends MenuOptions { place: Place; anchor: Element | null; entries: MenuEntry[] }
const MenuContext = createContext<((request: Request) => void) | null>(null);

export function MenuProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Request | null>(null);
  const close = useCallback(() => setRequest(null), []);
  const count = useRef(0);
  const open = useCallback((next: Request) => {
    if (!tidyEntries(next.entries).some(isItem)) return;
    count.current += 1;
    // The button of the open menu closes it.
    setRequest(current => (current && 'anchor' in current.place && 'anchor' in next.place && current.anchor === next.anchor ? null : next));
  }, []);
  return (
    <MenuContext.Provider value={open}>
      {children}
      {request && <MenuAt key={count.current} request={request} onClose={close} />}
    </MenuContext.Provider>
  );
}

function MenuAt({ request: { anchor, ...request }, onClose }: { request: Request; onClose: () => void }) {
  // Opened at the pointer, the menu is about something all the same.
  useEffect(() => {
    if (!anchor || 'anchor' in request.place) return;
    anchor.classList.add('ctx-on');
    return () => anchor.classList.remove('ctx-on');
  }, [anchor, request.place]);
  return <OpenMenu {...request} onClose={onClose} />;
}

/**
 * `onContextMenu` handler factory: a menu at the pointer, or under the button
 * when a click asked for it. Without a provider
 * (isolated component tests) the native menu stays.
 */
export function useContextMenu(): (
  event: ReactMouseEvent | MouseEvent,
  entries: MenuEntry[] | (() => MenuEntry[]),
  /** What the menu is about, when not the handler's element (a message
   *  inside the transcript). */
  anchor?: Element | null,
  label?: string,
) => void {
  const open = useContext(MenuContext);
  return useCallback((event, entries, anchor, label) => {
    if (!open) return;
    const list = typeof entries === 'function' ? entries() : entries;
    if (!list.some(isItem)) return;
    event.preventDefault();
    event.stopPropagation();
    const from = event.currentTarget instanceof Element ? event.currentTarget : null;
    // A button's click opens it at the button, so the menu never lies on it.
    const button = event.type === 'click' ? from : null;
    open({
      place: button ? { anchor: button } : { point: { x: event.clientX, y: event.clientY } },
      ...(button && event.detail === 0 && { first: true }),
      entries: list,
      anchor: anchor !== undefined ? anchor : from,
      ...(label ? { label } : {}),
    });
  }, [open]);
}

/** A menu at an element (a ⌄ button, a pill) rather than at the pointer. */
export function useAnchoredMenu(): (at: Element | ReactMouseEvent, entries: MenuEntry[], options?: MenuOptions) => void {
  const open = useContext(MenuContext);
  return useCallback((at, entries, options) => {
    if (!open) return;
    const anchor = at instanceof Element ? at : at.currentTarget;
    open({ place: { anchor }, anchor, entries, ...(!(at instanceof Element) && at.detail === 0 && { first: true }), ...options });
  }, [open]);
}

/** The menu of a row that has no button for it: right-click, or ⇧F10 and the
 *  menu key while the row has the focus. */
export function useRowMenu() {
  const openAt = useContextMenu();
  const openUnder = useAnchoredMenu();
  return (label: string, entries: MenuEntry[] | (() => MenuEntry[])) => ({
    'aria-keyshortcuts': 'Shift+F10',
    onContextMenu: (event: ReactMouseEvent) => openAt(event, entries, undefined, label),
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      openUnder(event.currentTarget, typeof entries === 'function' ? entries() : entries, { label, first: true });
    },
  });
}
