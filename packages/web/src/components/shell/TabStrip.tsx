import {
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import type { TabDot } from '../../workbench/tab-status.js';
import { useContextMenu, type ContextMenuEntry } from '../ContextMenu.js';

/** What a tab shows: its title, icon, and a status dot ('dirty' for an
 *  unsaved file). */
export interface TabFace {
  title: string;
  icon: ReactNode;
  dot?: TabDot | 'dirty' | null;
  /** Compact numeric unread pill (shown when > 0, capped at 99+). */
  badge?: number | null;
  /** Accessible label for the unread pill. */
  badgeLabel?: string;
  unreadLabel?: string;
  tooltip?: string;
}

const DOT_CLASS: Record<string, string> = {
  done: 'st-done',
  running: 'st-work',
  pending: 'st-need',
  failed: 'st-fail',
  dirty: 'dirty',
};

/**
 * One folder tab (style B), the same everywhere a strip of tabs appears:
 * the main panes, the right panel (Browser, Terminal) and the side chats.
 * A status dot takes its own small space; the × replaces it on hover and
 * takes no width otherwise.
 */
export function TabItem({
  id,
  face,
  on,
  preview = false,
  dragSource = false,
  closable = true,
  shift = 0,
  testId,
  closeTestId,
  renaming = false,
  onRename,
  onRenameCancel,
  onActivate,
  onPin,
  onClose,
  onPointerDown,
  onContextMenu,
  extraClass = '',
  children,
}: {
  id: string;
  face: TabFace;
  on: boolean;
  preview?: boolean;
  dragSource?: boolean;
  closable?: boolean;
  /** Slides aside to open a gap while another tab is dragged. */
  shift?: number;
  testId?: string;
  closeTestId?: string;
  renaming?: boolean;
  onRename?: (name: string) => void;
  onRenameCancel?: () => void;
  onActivate: () => void;
  onPin?: () => void;
  onClose?: () => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onContextMenu?: HTMLAttributes<HTMLDivElement>['onContextMenu'];
  extraClass?: string;
  /** Extra content after the title (a state word). */
  children?: ReactNode;
}) {
  const t = useT();
  const dotClass = face.dot ? ` dotted ${DOT_CLASS[face.dot]}` : '';
  return (
    <div
      role="tab"
      tabIndex={on ? 0 : -1}
      aria-selected={on}
      data-tab-id={id}
      data-testid={testId}
      className={`tab${on ? ' on' : ''}${preview ? ' preview' : ''}${dotClass}${dragSource ? ' drag-src' : ''}${extraClass}`}
      style={shift ? { transform: `translateX(${shift}px)` } : undefined}
      title={face.tooltip ?? face.title}
      onPointerDown={event => {
        if ((event.target as HTMLElement).closest('.tab-x, .tab-rename')) return;
        onPointerDown?.(event);
      }}
      onClick={onActivate}
      onDoubleClick={onPin}
      onAuxClick={event => { if (event.button === 1 && closable && onClose) { event.preventDefault(); onClose(); } }}
      onKeyDown={event => {
        if (renaming) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onActivate();
        }
      }}
      onContextMenu={onContextMenu}
    >
      <span className="tl" aria-hidden>{face.icon}</span>
      {renaming ? (
        <RenameInput initial={face.title} onDone={name => onRename?.(name)} onCancel={() => onRenameCancel?.()} />
      ) : (
        <span className="tt" style={face.unreadLabel ? { fontWeight: 700 } : undefined} title={face.tooltip ?? face.title}>{face.title}</span>
      )}
      {children}
      {face.unreadLabel && <span className="cv-dot" data-tone="unread" role="img" aria-label={face.unreadLabel} />}
      {typeof face.badge === 'number' && face.badge > 0 && (
        <span className="tab-badge" data-testid={`tab-badge-${id}`} aria-label={face.badgeLabel}>
          {face.badge > 99 ? '99+' : face.badge}
        </span>
      )}
      {face.dot && <span className="visually-hidden">{t(`tabs.dot.${face.dot}`)}</span>}
      {closable && onClose && (
        <button
          type="button"
          className="tab-x"
          tabIndex={-1}
          data-testid={closeTestId}
          aria-label={`${t('common.close')} ${face.title}`}
          title={t('common.close')}
          onClick={event => { event.stopPropagation(); onClose(); }}
        >
          <X aria-hidden />
        </button>
      )}
    </div>
  );
}

function RenameInput({ initial, onDone, onCancel }: { initial: string; onDone: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const name = value.trim();
    if (commit && name && name !== initial) onDone(name);
    else onCancel();
  };
  return (
    <input
      className="tab-rename"
      autoFocus
      value={value}
      aria-label={initial}
      onFocus={event => event.currentTarget.select()}
      onChange={event => setValue(event.target.value)}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Enter') finish(true);
        if (event.key === 'Escape') finish(false);
      }}
      onBlur={() => finish(true)}
    />
  );
}

/** Keep the right end flush when the tabs fill the strip. */
export function useStripMeasure(
  stripRef: RefObject<HTMLElement | null>,
  tabsRef: RefObject<HTMLElement | null>,
  key: unknown,
): void {
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const tabs = tabsRef.current;
    if (!strip || !tabs) return;
    const measure = () => {
      strip.classList.toggle('full', tabs.scrollWidth >= strip.clientWidth - 2 && tabs.children.length > 0);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [stripRef, tabsRef, key]);
}

export interface StripTab {
  id: string;
  face: TabFace;
  preview?: boolean;
  /** Without it, the tab has no × (closing happens elsewhere). */
  closable?: boolean;
  testId?: string;
  closeTestId?: string;
  extraClass?: string;
  /** Extra content after the title. */
  after?: ReactNode;
}

interface StripDrag {
  id: string;
  width: number;
  offsetX: number;
  offsetY: number;
  x: number;
  y: number;
  index: number;
}

/**
 * A strip of folder tabs for a panel (the right panel's Browser and
 * Terminal, the side chats): the main panes' tabs and style, a right-click
 * menu per tab and on the strip, drag to reorder within the strip (the
 * others slide aside), inline rename, and the panel's actions as quiet
 * icons at the right end.
 */
export function TabStrip({
  tabs,
  activeId,
  label,
  onActivate,
  onClose,
  onPin,
  onReorder,
  tabMenu,
  stripMenu,
  actions,
  renamingId = null,
  onRename,
  onRenameCancel,
  testId,
  className = '',
}: {
  tabs: StripTab[];
  activeId: string | null;
  label: string;
  onActivate: (id: string) => void;
  onClose?: (id: string) => void;
  onPin?: (id: string) => void;
  onReorder?: (id: string, index: number) => void;
  tabMenu?: (id: string) => ContextMenuEntry[];
  stripMenu?: () => ContextMenuEntry[];
  actions?: ReactNode;
  renamingId?: string | null;
  onRename?: (id: string, name: string) => void;
  onRenameCancel?: () => void;
  testId?: string;
  className?: string;
}) {
  const openMenu = useContextMenu();
  const stripRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<StripDrag | null>(null);
  const dragRef = useRef<StripDrag | null>(null);
  dragRef.current = drag;
  const suppressClick = useRef(false);
  useStripMeasure(stripRef, tabsRef, tabs.map(tab => `${tab.id}:${tab.face.title}`).join('\n'));

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>, id: string) => {
    if (event.button !== 0 || !onReorder || renamingId) return;
    const element = event.currentTarget;
    const rect = element.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;
    const indexAt = (x: number) => {
      const container = tabsRef.current;
      if (!container) return 0;
      const base = container.getBoundingClientRect().left;
      let index = 0;
      for (const tab of Array.from(container.querySelectorAll<HTMLElement>('.tab'))) {
        if (tab.dataset.tabId === id) continue;
        if (base + tab.offsetLeft + tab.offsetWidth / 2 < x) index += 1;
      }
      return index;
    };
    const onMove = (move: PointerEvent) => {
      if (!active) {
        if (Math.hypot(move.clientX - startX, move.clientY - startY) < 5) return;
        active = true;
        document.body.classList.add('tab-dragging');
      }
      setDrag({
        id,
        width: rect.width,
        offsetX: startX - rect.left,
        offsetY: startY - rect.top,
        x: move.clientX,
        y: move.clientY,
        index: indexAt(move.clientX),
      });
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.body.classList.remove('tab-dragging');
    };
    const onUp = () => {
      finish();
      const current = dragRef.current;
      setDrag(null);
      if (!active || !current) return;
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 0);
      onReorder(current.id, current.index);
    };
    const onCancel = () => { finish(); setDrag(null); };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const dragged = drag ? tabs.find(tab => tab.id === drag.id) : undefined;
  let visibleIndex = 0;
  return (
    <div
      className={`strip panel-strip${className ? ` ${className}` : ''}`}
      ref={stripRef}
      data-testid={testId}
      onContextMenu={stripMenu ? event => {
        if ((event.target as HTMLElement).closest('.tab')) return;
        openMenu(event, stripMenu);
      } : undefined}
    >
      <div className={`tabs${drag ? ' sliding' : ''}`} ref={tabsRef} role="tablist" aria-label={label}>
        {tabs.map(tab => {
          const dragging = drag?.id === tab.id;
          const index = dragging ? -1 : visibleIndex++;
          const shift = drag && !dragging && index >= drag.index ? drag.width + 4 : 0;
          return (
            <TabItem
              key={tab.id}
              id={tab.id}
              face={tab.face}
              on={tab.id === activeId}
              preview={tab.preview}
              dragSource={dragging}
              shift={shift}
              closable={tab.closable !== false}
              testId={tab.testId}
              closeTestId={tab.closeTestId}
              extraClass={tab.extraClass ? ` ${tab.extraClass}` : ''}
              renaming={renamingId === tab.id}
              onRename={name => onRename?.(tab.id, name)}
              onRenameCancel={onRenameCancel}
              onActivate={() => { if (!suppressClick.current) onActivate(tab.id); }}
              onPin={onPin ? () => onPin(tab.id) : undefined}
              onClose={onClose ? () => onClose(tab.id) : undefined}
              onPointerDown={event => startDrag(event, tab.id)}
              onContextMenu={tabMenu ? event => openMenu(event, () => tabMenu(tab.id)) : undefined}
            >
              {tab.after}
            </TabItem>
          );
        })}
      </div>
      <span className="strip-fill" />
      {actions && <div className="strip-acts">{actions}</div>}
      {drag && dragged && createPortal(
        <div
          className={`tab-ghost lift${dragged.preview ? ' preview' : ''}`}
          style={{ left: drag.x - drag.offsetX, top: drag.y - drag.offsetY, width: drag.width }}
          aria-hidden
        >
          <span className="tl">{dragged.face.icon}</span>
          <span className="tt">{dragged.face.title}</span>
        </div>,
        document.body,
      )}
    </div>
  );
}

/** Close, Close others, Close all: the tab menu every strip starts with. */
export function closeMenuEntries(input: {
  id: string;
  ids: readonly string[];
  close: (id: string) => void;
  t: (key: string) => string;
}): ContextMenuEntry[] {
  const others = input.ids.filter(candidate => candidate !== input.id);
  return [
    { id: 'close', label: input.t('tabs.close'), onSelect: () => input.close(input.id) },
    { id: 'close-others', label: input.t('tabs.closeOthers'), disabled: others.length === 0, onSelect: () => others.forEach(id => input.close(id)) },
    { id: 'close-all', label: input.t('tabs.closeAll'), onSelect: () => input.ids.forEach(id => input.close(id)) },
  ];
}
