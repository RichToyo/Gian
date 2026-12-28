import { useEffect, useRef } from 'react';
import { History } from 'lucide-react';
import { ago } from '../../botsv8/BotsSidebar.js';
import { useT } from '../../i18n/index.js';
import type { PlaceDescription } from '../../nav/places.js';
import { OPENS } from '../../workbench/open-gesture.js';
import { recentKey, updateRecent, useRecent, type RecentPlace, type RecentTarget } from '../../nav/recent-places.js';
import { IconButton, useMenuButton, type MenuEntry } from '../../ui/index.js';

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
 * The History button and its menu (v0.8.4): recent places, newest first, each
 * once. It opens with the place before this one chosen, so Enter goes back to it.
 */
export function HistoryMenu({ here, exists, gone, describe, onOpen, onClear }: HistoryMenuProps) {
  const t = useT();
  const recent = useRecent();
  const { open, button, menu } = useMenuButton(() => {
    const now = Date.now();
    const shown = new Set(here.map(recentKey));
    const rows = recent.flatMap((item: RecentPlace): MenuEntry[] => {
      const key = recentKey(item.target);
      if (shown.has(key) || !exists(item.target)) return [];
      // The names as they are now; what the row kept while they load.
      const live = describe(item.target);
      const label = live?.name || item.name;
      if (!label) return [];
      return [{
        id: key, label, detail: live?.context || item.context, picture: live?.icon ?? <History size={16} />,
        hint: now - item.at < 60_000 ? t('nav.history.now') : ago(new Date(item.at).toISOString(), now),
        testId: 'history-row', attributes: OPENS, onSelect: () => onOpen(item.target),
      }];
    });
    return [
      { kind: 'header', id: 'title', label: t('nav.history.title') },
      ...(rows.length === 0 ? [{ kind: 'note' as const, id: 'empty', label: t('nav.history.empty') }] : [
        ...rows,
        { kind: 'separator' as const, id: 'sep' },
        { id: 'clear', label: t('nav.history.clear'), foot: true, keepOpen: true, testId: 'history-clear', onSelect: onClear },
      ]),
    ];
  }, { label: t('nav.history.title'), first: true, testId: 'history-popover' });

  const goneRef = useRef(gone);
  goneRef.current = gone;
  useEffect(() => {
    if (open) updateRecent(list => (list.some(item => goneRef.current(item.target)) ? list.filter(item => !goneRef.current(item.target)) : list));
  }, [open]);

  return (
    <>
      <IconButton size="bar" icon={<History />} label={t('nav.history.title')} data-testid="topbar-history" {...button} />
      {menu}
    </>
  );
}
