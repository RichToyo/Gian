import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { History } from 'lucide-react';
import { ago } from '../../botsv8/BotsSidebar.js';
import { useT } from '../../i18n/index.js';
import type { PlaceDescription } from '../../nav/places.js';
import { OPENS } from '../../workbench/open-gesture.js';
import { recentKey, updateRecent, useRecent, type RecentPlace, type RecentTarget } from '../../nav/recent-places.js';

export interface HistoryMenuProps {
  /** What is on screen now: the list leaves it out. */
  here: readonly RecentTarget[];
  exists: (target: RecentTarget) => boolean;
  /** Deleted or left, as far as the app knows: the row goes for good. */
  gone: (target: RecentTarget) => boolean;
  describe: (target: RecentTarget) => PlaceDescription | null;
  onOpen: (target: RecentTarget) => void;
  onClear: () => void;
}

/**
 * The History button and its list (v0.8.4): recent places, newest first, each
 * once. The list opens with the place before this one focused, so Enter goes
 * back to it; arrows, Home and End move, Escape closes.
 */
export function HistoryMenu(props: HistoryMenuProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => { if (!wrapRef.current?.contains(event.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [open]);
  return (
    <div className="tb-history" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`tb-icon${open ? ' on' : ''}`}
        data-testid="topbar-history"
        aria-label={t('nav.history.title')}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('nav.history.title')}
        onClick={() => setOpen(value => !value)}
      >
        <History aria-hidden />
      </button>
      {open && (
        <HistoryList
          {...props}
          onOpen={target => { setOpen(false); props.onOpen(target); }}
          onClose={() => { setOpen(false); buttonRef.current?.focus(); }}
        />
      )}
    </div>
  );
}

function HistoryList({ here, exists, gone, describe, onOpen, onClear, onClose }: HistoryMenuProps & { onClose: () => void }) {
  const t = useT();
  const popRef = useRef<HTMLDivElement>(null);
  const recent = useRecent();
  const now = Date.now();
  const shown = new Set(here.map(recentKey));
  const rows = recent.flatMap((item: RecentPlace) => {
    const key = recentKey(item.target);
    if (shown.has(key) || !exists(item.target)) return [];
    // The names as they are now; what the row kept while they load.
    const live = describe(item.target);
    const name = live?.name || item.name;
    return name ? [{ ...item, key, name, context: live?.context || item.context, icon: live?.icon ?? <History size={16} aria-hidden /> }] : [];
  });
  const empty = rows.length === 0;

  const goneRef = useRef(gone);
  goneRef.current = gone;
  useEffect(() => {
    updateRecent(list => (list.some(item => goneRef.current(item.target)) ? list.filter(item => !goneRef.current(item.target)) : list));
  }, []);
  // The first row, or the empty list itself (also after Clear).
  useEffect(() => { (popRef.current?.querySelector<HTMLElement>('.hist-row') ?? popRef.current)?.focus(); }, [empty]);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    const items = [...(popRef.current?.querySelectorAll<HTMLElement>('.hist-row') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to = event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? (at < 0 ? items.length : at) - 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : null;
    if (to === null || items.length === 0) return;
    event.preventDefault();
    items[(to + items.length) % items.length]!.focus();
  };

  return (
    <div ref={popRef} className="hist-pop" role="dialog" aria-label={t('nav.history.title')} tabIndex={-1} data-testid="history-popover" onKeyDown={onKeyDown}>
      <div className="hist-head">
        <h2>{t('nav.history.title')}</h2>
        {!empty && <button type="button" className="hist-clear" data-testid="history-clear" onClick={onClear}>{t('nav.history.clear')}</button>}
      </div>
      {empty ? (
        <p className="hist-empty" data-testid="history-empty">{t('nav.history.empty')}</p>
      ) : (
        <ul className="hist-list">
          {rows.map(row => (
            <li key={row.key}>
              <button type="button" className="hist-row" data-testid="history-row" data-key={row.key} title={row.context ? `${row.name}\n${row.context}` : row.name} {...OPENS} onClick={() => onOpen(row.target)}>
                <span className="hist-ic">{row.icon}</span>
                <span className="hist-text">
                  <span className="hist-name">{row.name}</span>
                  {row.context && <span className="hist-context">{row.context}</span>}
                </span>
                <time className="hist-time" dateTime={new Date(row.at).toISOString()}>{now - row.at < 60_000 ? t('nav.history.now') : ago(new Date(row.at).toISOString(), now)}</time>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
