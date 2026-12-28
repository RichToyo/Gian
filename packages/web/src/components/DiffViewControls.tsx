import { useCallback, useSyncExternalStore } from 'react';
import { ArrowDown, ArrowUp, Columns2, Rows2, WrapText } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { IconButton } from '../ui/index.js';
import { LineCounts } from './DocParts.js';

const WRAP_KEY = 'gian.sheet.wordwrap';
const SPLIT_KEY = 'gian.sheet.diffsplit';

const subscribers = new Set<() => void>();

function readBool(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    if (value === null) return fallback;
    return value === 'on' || value === 'true';
  } catch {
    return fallback;
  }
}

function subscribe(onStoreChange: () => void): () => void {
  subscribers.add(onStoreChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === WRAP_KEY || event.key === SPLIT_KEY) onStoreChange();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    subscribers.delete(onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

function writeBool(key: string, value: boolean): void {
  try { localStorage.setItem(key, value ? 'on' : 'off'); } catch { /* storage disabled */ }
  subscribers.forEach(notify => notify());
}

/** Shared panel-2 preferences. Diffs and History remain mounted while the
 *  user switches rails, so localStorage alone cannot keep their React state
 *  synchronized inside the same browser document. */
export function useDiffViewPreferences() {
  const wrap = useSyncExternalStore(
    subscribe,
    () => readBool(WRAP_KEY, true),
    () => true,
  );
  const split = useSyncExternalStore(
    subscribe,
    () => readBool(SPLIT_KEY, true),
    () => true,
  );
  const toggleWrap = useCallback(() => writeBool(WRAP_KEY, !readBool(WRAP_KEY, true)), []);
  const toggleSplit = useCallback(() => writeBool(SPLIT_KEY, !readBool(SPLIT_KEY, true)), []);

  return { wrap, split, toggleWrap, toggleSplit };
}

/** How many files, and how many lines came in and went out. */
export function DiffStats({ files }: { files: ReadonlyArray<{ added: number; removed: number }> }) {
  const t = useT();
  const sum = (key: 'added' | 'removed') => files.reduce((total, file) => total + file[key], 0);
  return (
    <span className="tool-title">
      <span className="tool-count">{files.length} {t(files.length === 1 ? 'changes.file' : 'changes.files')}</span>
      <LineCounts added={sum('added')} removed={sum('removed')} />
    </span>
  );
}

export function FileNavigationControls({ canPrevious, canNext, previous, next }: {
  canPrevious: boolean;
  canNext: boolean;
  previous: () => void;
  next: () => void;
}) {
  const t = useT();
  return (
    <>
      <IconButton size="composer" icon={<ArrowUp />} label={t('sheet.diff.previousFile')} disabled={!canPrevious} onClick={previous} />
      <IconButton size="composer" icon={<ArrowDown />} label={t('sheet.diff.nextFile')} disabled={!canNext} onClick={next} />
    </>
  );
}

export function DiffViewControls({ split, wrap, onToggleSplit, onToggleWrap }: {
  split: boolean;
  wrap: boolean;
  onToggleSplit: () => void;
  onToggleWrap: () => void;
}) {
  const t = useT();
  return (
    <>
      <IconButton size="composer" icon={split ? <Columns2 data-icon="side-by-side" /> : <Rows2 data-icon="stacked" />}
        label={t(split ? 'sheet.diffview.toStacked' : 'sheet.diffview.toSplit')}
        aria-pressed={split}
        data-layout={split ? 'side-by-side' : 'stacked'}
        onClick={onToggleSplit} />
      <IconButton size="composer" icon={<WrapText />} label={t(wrap ? 'sheet.wordwrap.disable' : 'sheet.wordwrap.enable')} aria-pressed={wrap} onClick={onToggleWrap} />
    </>
  );
}
