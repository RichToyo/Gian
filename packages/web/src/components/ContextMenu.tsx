import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useId,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink } from 'lucide-react';
import { asNewTab } from '../workbench/open-gesture.js';

/**
 * Right-click menus (0.7.0 IDE shell): rows, tabs, the tab strip, Worker
 * cards, messages and files carry their actions here instead of hover
 * buttons. One menu at a time, at the pointer, kept inside the window;
 * arrows move, Enter picks, Esc or a click elsewhere closes.
 */
export type ContextMenuEntry =
  | {
      kind?: 'item';
      id: string;
      label: string;
      icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
      /** A picture of its own instead, e.g. a tab's icon. */
      picture?: ReactNode;
      /** After the label, e.g. a tab's unread count. */
      marks?: ReactNode;
      /** Shown right-aligned, e.g. "⌘\". */
      shortcut?: string;
      /** Quiet right-aligned detail, e.g. a reminder's time ("18:00"). */
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      /** Tooltip, e.g. why a standard control is greyed. */
      title?: string;
      /** A small check on the right (toggles such as "Pinned"). */
      checked?: boolean;
      /** Opens a second menu beside this item ("Side chats (2) ›"). */
      submenu?: ContextMenuEntry[];
      onSelect: () => void;
    }
  | { kind: 'separator'; id: string }
  /** A quiet heading line ("Worker · Codex"). */
  | { kind: 'header'; id: string; label: string };

export interface ContextMenuRequest {
  x: number;
  y: number;
  entries: ContextMenuEntry[];
  /** The element the menu is about, outlined while the menu is open. */
  anchor?: Element | null;
  /** The menu's name for a screen reader. */
  label?: string;
  /** Opened with the keyboard: the first item is already chosen. */
  first?: boolean;
}

type OpenMenu = (request: ContextMenuRequest) => void;

const ContextMenuContext = createContext<OpenMenu | null>(null);

/** Drop separators at the ends and doubled ones (entries are often built
 *  conditionally). */
export function tidyEntries(entries: ContextMenuEntry[]): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === 'separator') {
      if (out.length === 0 || out[out.length - 1]!.kind === 'separator') continue;
    }
    out.push(entry);
  }
  while (out.length > 0 && out[out.length - 1]!.kind === 'separator') out.pop();
  return out;
}

/** "Open in new tab", the first entry of every row that opens something. */
export const newTabEntry = (t: (key: string) => string, open: () => void): ContextMenuEntry =>
  ({ id: 'new-tab', label: t('rowMenu.newTab'), icon: ExternalLink, onSelect: () => asNewTab(open) });

function isItem(entry: ContextMenuEntry): entry is Extract<ContextMenuEntry, { onSelect: () => void }> {
  return entry.kind === undefined || entry.kind === 'item';
}

export function ContextMenuProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<ContextMenuRequest | null>(null);
  const open = useCallback<OpenMenu>(next => {
    const entries = tidyEntries(next.entries);
    if (!entries.some(isItem)) return;
    setRequest({ ...next, entries });
  }, []);
  const close = useCallback(() => setRequest(null), []);
  return (
    <ContextMenuContext.Provider value={open}>
      {children}
      {request && <ContextMenuSurface request={request} onClose={close} />}
    </ContextMenuContext.Provider>
  );
}

/**
 * `onContextMenu` handler factory. Without a provider (isolated component
 * tests) the native menu stays.
 */
export function useContextMenu(): (
  event: ReactMouseEvent | MouseEvent,
  entries: ContextMenuEntry[] | (() => ContextMenuEntry[]),
  /** What the menu is about, when not the handler's element (a message
   *  inside the transcript). */
  anchor?: Element | null,
  label?: string,
) => void {
  const open = useContext(ContextMenuContext);
  return useCallback((event, entries, anchor, label) => {
    if (!open) return;
    const list = typeof entries === 'function' ? entries() : entries;
    if (!list.some(isItem)) return;
    event.preventDefault();
    event.stopPropagation();
    open({
      x: event.clientX,
      y: event.clientY,
      entries: list,
      anchor: anchor !== undefined ? anchor : event.currentTarget instanceof Element ? event.currentTarget : null,
      ...(label ? { label } : {}),
    });
  }, [open]);
}

/** Open a menu under an element (a caret button, a pill) rather than at the
 *  pointer. */
export function useAnchoredMenu(): (anchor: Element, entries: ContextMenuEntry[], how?: Pick<ContextMenuRequest, 'label' | 'first'>) => void {
  const open = useContext(ContextMenuContext);
  return useCallback((anchor, entries, how) => {
    if (!open) return;
    const rect = anchor.getBoundingClientRect();
    open({ x: rect.left, y: rect.bottom + 4, entries, anchor, ...how });
  }, [open]);
}

/** The menu of a row that has no button for it: right-click, or ⇧F10 and the
 *  menu key while the row has the focus. */
export function useRowMenu() {
  const openAt = useContextMenu();
  const openUnder = useAnchoredMenu();
  return (label: string, entries: ContextMenuEntry[]) => ({
    'aria-keyshortcuts': 'Shift+F10',
    onContextMenu: (event: ReactMouseEvent) => openAt(event, entries, undefined, label),
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      openUnder(event.currentTarget, entries, { label, first: true });
    },
  });
}

function ContextMenuSurface({ request, onClose: onGone }: { request: ContextMenuRequest; onClose: () => void }) {
  const id = useId();
  // Where the focus goes when the menu still has it at the end.
  const [from] = useState(() => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null));
  const onClose = useCallback(() => {
    if (menuRef.current?.contains(document.activeElement) && from?.isConnected) from.focus({ preventScroll: true });
    onGone();
  }, [from, onGone]);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const items = useMemo(() => request.entries.filter(isItem), [request.entries]);
  const [focused, setFocused] = useState<number>(() => (request.first ? items.findIndex(item => !item.disabled) : -1));

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const maxLeft = Math.max(4, window.innerWidth - width - 4);
    const maxTop = Math.max(4, window.innerHeight - height - 4);
    // Flip up when there is no room below the pointer.
    const top = request.y + height > window.innerHeight - 4 ? Math.max(4, request.y - height) : request.y;
    setPosition({ left: Math.min(Math.max(4, request.x), maxLeft), top: Math.min(top, maxTop) });
    // A menu higher than the window scrolls: what is chosen now is in view.
    const now = menu.querySelector<HTMLElement>('[aria-checked="true"]');
    if (now) menu.scrollTop = now.offsetTop - menu.clientHeight / 2;
    menu.focus({ preventScroll: true });
  }, [request]);

  useEffect(() => {
    const anchor = request.anchor;
    anchor?.classList.add('ctx-on');
    return () => anchor?.classList.remove('ctx-on');
  }, [request.anchor]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent | MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      if ((event.target as Element | null)?.closest?.('.ctx-menu')) return;
      onClose();
    };
    const onScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('contextmenu', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('contextmenu', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  const move = (delta: 1 | -1) => {
    if (items.length === 0) return;
    let index = focused;
    for (let step = 0; step < items.length; step += 1) {
      index = (index + delta + items.length) % items.length;
      if (!items[index]!.disabled) break;
    }
    setFocused(index);
    menuRef.current?.querySelectorAll('.ctx-item')[index]?.scrollIntoView?.({ block: 'nearest' });
  };

  const [sub, setSub] = useState<{ index: number; x: number; y: number } | null>(null);
  const openSub = (index: number, element: HTMLElement | null) => {
    const entry = items[index];
    if (!entry?.submenu || entry.disabled || !element) { setSub(null); return; }
    const rect = element.getBoundingClientRect();
    setSub({ index, x: rect.right + 2, y: rect.top - 4 });
  };
  const pick = (entry: Extract<ContextMenuEntry, { onSelect: () => void }>, element?: HTMLElement | null) => {
    if (entry.disabled) return;
    if (entry.submenu) { openSub(items.indexOf(entry), element ?? null); return; }
    onClose();
    entry.onSelect();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="ctx-menu"
      role="menu"
      tabIndex={-1}
      aria-label={request.label}
      aria-activedescendant={items[focused] ? `${id}-${focused}` : undefined}
      data-testid="context-menu"
      style={position ? { left: position.left, top: position.top } : { left: 0, top: 0, visibility: 'hidden' }}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
        else if (event.key === 'ArrowDown') { event.preventDefault(); move(1); }
        else if (event.key === 'ArrowUp') { event.preventDefault(); move(-1); }
        else if (event.key === 'ArrowRight' && items[focused]?.submenu) {
          event.preventDefault();
          openSub(focused, menuRef.current?.querySelectorAll<HTMLElement>('.ctx-item')[focused] ?? null);
        }
        else if (event.key === 'ArrowLeft' && sub) { event.preventDefault(); setSub(null); }
        else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          const entry = items[focused];
          if (entry) pick(entry, menuRef.current?.querySelectorAll<HTMLElement>('.ctx-item')[focused] ?? null);
        }
      }}
    >
      {request.entries.map(entry => {
        if (entry.kind === 'separator') return <div key={entry.id} className="ctx-sep" role="separator" />;
        if (entry.kind === 'header') return <div key={entry.id} className="ctx-head">{entry.label}</div>;
        const Icon = entry.icon;
        const index = items.indexOf(entry);
        return (
          <button
            key={entry.id}
            id={`${id}-${index}`}
            type="button"
            role={entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={entry.checked}
            data-testid={`ctx-${entry.id}`}
            className={`ctx-item${entry.danger ? ' danger' : ''}${index === focused ? ' focused' : ''}`}
            disabled={entry.disabled}
            title={entry.title}
            aria-haspopup={entry.submenu ? 'menu' : undefined}
            aria-expanded={entry.submenu ? sub?.index === index : undefined}
            onMouseEnter={event => {
              setFocused(index);
              if (entry.submenu) openSub(index, event.currentTarget);
              else if (sub) setSub(null);
            }}
            onClick={event => pick(entry, event.currentTarget)}
          >
            {Icon ? <Icon size={14} aria-hidden /> : <span className="ctx-noicon" aria-hidden>{entry.picture}</span>}
            <span className="ctx-label">{entry.label}</span>
            {entry.marks}
            {entry.checked && <span className="ctx-check" aria-hidden>✓</span>}
            {entry.hint && <span className="ctx-kbd ctx-hint">{entry.hint}</span>}
            {entry.shortcut && <kbd className="ctx-kbd">{entry.shortcut}</kbd>}
            {entry.submenu && <span className="ctx-more" aria-hidden>›</span>}
          </button>
        );
      })}
      {sub && items[sub.index]?.submenu && (
        <SubmenuSurface entries={tidyEntries(items[sub.index]!.submenu!)} x={sub.x} y={sub.y} onClose={onClose} />
      )}
    </div>,
    document.body,
  );
}

/** The second menu beside a "›" item: plain items, picked like the first. */
function SubmenuSurface({ entries, x, y, onClose }: {
  entries: ContextMenuEntry[];
  x: number;
  y: number;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const left = x + menu.offsetWidth > window.innerWidth - 4 ? Math.max(4, x - menu.offsetWidth - 4) : x;
    const top = Math.min(y, Math.max(4, window.innerHeight - menu.offsetHeight - 4));
    setPosition({ left, top });
  }, [x, y]);
  return createPortal(
    <div
      ref={ref}
      className="ctx-menu ctx-sub"
      role="menu"
      data-testid="context-submenu"
      style={position ? { left: position.left, top: position.top } : { left: 0, top: 0, visibility: 'hidden' }}
      onContextMenu={event => event.preventDefault()}
    >
      {entries.map(entry => {
        if (entry.kind === 'separator') return <div key={entry.id} className="ctx-sep" role="separator" />;
        if (entry.kind === 'header') return <div key={entry.id} className="ctx-head">{entry.label}</div>;
        const Icon = entry.icon;
        return (
          <button
            key={entry.id}
            type="button"
            role={entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={entry.checked}
            data-testid={`ctx-${entry.id}`}
            className={`ctx-item${entry.danger ? ' danger' : ''}`}
            disabled={entry.disabled}
            title={entry.title}
            onClick={() => { if (entry.disabled) return; onClose(); entry.onSelect(); }}
          >
            {Icon ? <Icon size={14} aria-hidden /> : <span className="ctx-noicon" aria-hidden />}
            <span className="ctx-label">{entry.label}</span>
            {entry.checked && <span className="ctx-check" aria-hidden>✓</span>}
            {entry.hint && <span className="ctx-kbd ctx-hint">{entry.hint}</span>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
