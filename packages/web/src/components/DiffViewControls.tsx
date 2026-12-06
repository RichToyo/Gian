import { useCallback, useSyncExternalStore } from 'react';
import { ArrowDown, ArrowUp, Columns2, Rows2, WrapText } from 'lucide-react';
import { useT } from '../i18n/index.js';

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

export function FileNavigationControls({
  canPrevious,
  canNext,
  onPrevious,
  onNext,
}: {
  canPrevious: boolean;
  canNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
}) {
  const t = useT();
  return (
    <span className="diff-file-navigation">
      <button className="sheet-tabs-act" type="button" disabled={!canPrevious}
              aria-label={t('sheet.diff.previousFile')} title={t('sheet.diff.previousFile')}
              onClick={onPrevious}>
        <ArrowUp aria-hidden />
      </button>
      <button className="sheet-tabs-act" type="button" disabled={!canNext}
              aria-label={t('sheet.diff.nextFile')} title={t('sheet.diff.nextFile')}
              onClick={onNext}>
        <ArrowDown aria-hidden />
      </button>
    </span>
  );
}

export function DiffViewControls({
  split,
  wrap,
  onToggleSplit,
  onToggleWrap,
}: {
  split: boolean;
  wrap: boolean;
  onToggleSplit: () => void;
  onToggleWrap: () => void;
}) {
  const t = useT();
  const layoutLabel = split ? t('sheet.diffview.toStacked') : t('sheet.diffview.toSplit');
  const wrapLabel = wrap ? t('sheet.wordwrap.disable') : t('sheet.wordwrap.enable');

  return (
    <>
      <button className="sheet-tabs-act diff-layout-toggle" type="button"
              aria-label={layoutLabel} title={layoutLabel} aria-pressed={split}
              data-layout={split ? 'side-by-side' : 'stacked'} onClick={onToggleSplit}>
        {split
          ? <Columns2 data-icon="side-by-side" aria-hidden />
          : <Rows2 data-icon="stacked" aria-hidden />}
      </button>
      <button className={`sheet-tabs-act diff-wrap-toggle${wrap ? ' active' : ''}`} type="button"
              aria-label={wrapLabel} title={wrapLabel} aria-pressed={wrap} onClick={onToggleWrap}>
        <WrapText aria-hidden />
      </button>
    </>
  );
}
