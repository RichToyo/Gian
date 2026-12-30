/**
 * The emoji picker (v0.8.5): search, what you used last, every group, your skin
 * tone. For the text boxes, and for a reaction to a message: with the ones that
 * are given most on top (`first`), or, where the Host takes no others, just
 * those (`only`). The keys: letters look for one, the
 * arrows walk over them, Enter takes the marked one, Escape closes. With Shift
 * it stays open for the next.
 */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Clock, Flag, Hand, Lightbulb, Leaf, Plane, Search, Shapes, Smile, Trophy, Utensils, type LucideIcon } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { cx } from '../../ui/cx.js';
import { dropAt, pageZoom, windowSize } from '../../ui/place.js';
import { IconButton, LiveInput, named, ofInputMethod } from '../../ui/index.js';
import { findEmoji, rememberEmoji, setEmojiTone, toned, useEmoji, useEmojiPrefs, type Emoji } from './emoji.js';
import './emoji-picker.css';

const ICONS: Record<string, LucideIcon> = {
  'Smileys & Emotion': Smile, 'People & Body': Hand, 'Animals & Nature': Leaf, 'Food & Drink': Utensils, 'Travel & Places': Plane,
  Activities: Trophy, Objects: Lightbulb, Symbols: Shapes, Flags: Flag,
};
const FIRST = 'first';
const USED = 'used';
const FOUND = 'found';
const PER_ROW = 9;
/** The hand that shows a skin tone. */
const HAND: Pick<Emoji, 'char' | 'light'> = { char: '✋', light: '✋🏻' };

interface Section { id: string; title: string; emoji: readonly Emoji[]; /** Where its first one is in the whole. */ from: number }

const Cells = memo(function Cells({ section, tone, now, isChosen, id }: {
  section: Section; tone: number; /** The marked one, if it is in here. */ now: number | null; isChosen: ((char: string) => boolean) | undefined; id: string;
}) {
  return (
    <div className="emoji-cells">
      {section.emoji.map((emoji, index) => {
        const char = toned(emoji, tone);
        const at = section.from + index;
        return (
          <button key={emoji.char} type="button" role="option" id={`${id}-${at}`} tabIndex={-1} data-at={at} aria-selected={isChosen ? isChosen(emoji.char) : at === now}
                  aria-label={emoji.name} data-emoji={emoji.char} className={cx('emoji-cell', at === now && 'is-now', isChosen?.(emoji.char) && 'is-chosen')}>{char}</button>
        );
      })}
    </div>
  );
});

export function EmojiPicker({ anchor, label, only, first, isChosen, note, onPick, onClose, testId = 'emoji-picker' }: {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  /** Just these, in this order. */
  only?: readonly string[] | undefined;
  /** These before all the others, under their own title. */
  first?: { title: string; emoji: readonly string[] } | undefined;
  /** Already given (your reactions), in any skin tone. */
  isChosen?: ((char: string) => boolean) | undefined;
  /** A line under them. */
  note?: string | undefined;
  /** `more`: with Shift, the picker stays for another one. */
  onPick: (char: string, more: boolean) => void;
  onClose: (byKey: boolean) => void;
  testId?: string;
}) {
  const t = useT();
  const id = useId();
  const all = useEmoji();
  const { used, tone } = useEmojiPrefs();
  const [query, setQuery] = useState('');
  const [marked, setMarked] = useState<number | null>(null);
  const [tones, setTones] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);

  const sections = useMemo<Section[]>(() => {
    // A short list needs no file; its names come with it.
    const every = all ?? [];
    const known = new Map(every.map(emoji => [emoji.char, emoji]));
    const offered = only ? only.flatMap(char => known.get(char) ?? { char, name: char, group: '', light: null }) : every;
    const titled: Array<Omit<Section, 'from'>> = query.trim()
      ? [{ id: FOUND, title: t('emoji.found'), emoji: findEmoji(offered, query) }]
      : only ? [{ id: FOUND, title: label, emoji: offered }]
        : [
          ...(first ? [{ id: FIRST, title: first.title, emoji: first.emoji.flatMap(char => known.get(char) ?? []) }] : []),
          { id: USED, title: t('emoji.used'), emoji: used.flatMap(char => known.get(char) ?? []) },
          ...[...new Set(every.map(emoji => emoji.group))].map(group => ({ id: group, title: t(`emoji.group.${group}`), emoji: every.filter(emoji => emoji.group === group) })),
        ];
    let from = 0;
    return titled.filter(section => section.emoji.length > 0).map(section => {
      const next = { ...section, from };
      from += section.emoji.length;
      return next;
    });
    // What was used last stays in its order while the picker is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, query, only, first?.title, label, t]);
  const count = sections.reduce((sum, section) => sum + section.emoji.length, 0);
  // What was looked for is found, and a short list starts at its first: Enter takes it.
  const now = marked !== null && marked < count ? marked : (query.trim() || only) && count ? 0 : null;
  const sectionOf = (at: number) => sections.find(section => at >= section.from && at < section.from + section.emoji.length) ?? null;
  const emojiAt = (at: number | null) => (at === null ? null : sectionOf(at)?.emoji[at - sectionOf(at)!.from] ?? null);
  const shown = emojiAt(now);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !anchor.current) return;
    const place = () => {
      if (!anchor.current) return;
      const zoom = pageZoom();
      const to = dropAt(anchor.current.getBoundingClientRect(), { width: box.offsetWidth * zoom, height: box.offsetHeight * zoom }, windowSize(), { side: 'above' });
      box.style.left = `${to.left / zoom}px`;
      box.style.top = `${to.top / zoom}px`;
      box.style.visibility = '';
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor, all]);
  useEffect(() => { fieldRef.current?.focus({ preventScroll: true }); }, []);

  const gone = useRef(onClose);
  gone.current = onClose;
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!boxRef.current?.contains(target) && !anchor.current?.contains(target)) gone.current(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [anchor]);

  const take = useCallback((emoji: Emoji, more: boolean) => {
    if (!only) rememberEmoji(emoji.char);
    onPick(toned(emoji, only ? 0 : tone), more);
  }, [only, onPick, tone]);
  const mark = (at: number) => {
    setMarked(at);
    document.getElementById(`${id}-${at}`)?.scrollIntoView?.({ block: 'nearest' });
  };
  /** A row up or down: the same column, or the last one of a shorter row. */
  const walk = (down: boolean) => {
    if (now === null) { if (count) mark(0); return; }
    const section = sectionOf(now)!;
    const place = now - section.from;
    const to = place + (down ? PER_ROW : -PER_ROW);
    if (to >= 0 && to < section.emoji.length) { mark(section.from + to); return; }
    const lastRow = (length: number) => Math.floor((length - 1) / PER_ROW) * PER_ROW;
    if (down && place < lastRow(section.emoji.length)) { mark(section.from + section.emoji.length - 1); return; }
    const other = sections[sections.indexOf(section) + (down ? 1 : -1)];
    if (!other) return;
    mark(other.from + Math.min(other.emoji.length - 1, (down ? 0 : lastRow(other.emoji.length)) + (place % PER_ROW)));
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (ofInputMethod(event)) return;
    const typing = query !== '' && marked === null;
    if (event.key === 'Escape') onClose(true);
    else if (event.key === 'ArrowDown') walk(true);
    else if (event.key === 'ArrowUp') walk(false);
    else if (event.key === 'ArrowRight' && !typing && count) mark(now === null ? 0 : Math.min(count - 1, now + 1));
    else if (event.key === 'ArrowLeft' && !typing && now !== null) mark(Math.max(0, now - 1));
    else if (event.key === 'Enter' && event.target === fieldRef.current) { if (shown) take(shown, event.shiftKey); }
    else { event.stopPropagation(); return; }
    event.preventDefault();
    event.stopPropagation();
  };
  const at = (target: EventTarget | null): number | null => {
    const cell = target instanceof Element ? target.closest<HTMLElement>('[data-at]') : null;
    return cell ? Number(cell.dataset.at) : null;
  };

  return createPortal(
    <div ref={boxRef} className={cx('emoji-picker', only && 'is-short')} role="dialog" aria-label={label} data-testid={testId} style={{ visibility: 'hidden' }}
         onKeyDown={onKeyDown} onMouseDown={event => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}>
      {!only && (
        <div className="emoji-tabs" role="toolbar" aria-label={t('emoji.groups')}>
          {[USED, ...Object.keys(ICONS)].map(group => {
            const Icon = ICONS[group] ?? Clock;
            return (
              <IconButton key={group} size="composer" icon={<Icon />} label={t(group === USED ? 'emoji.used' : `emoji.group.${group}`)} tabIndex={-1}
                          onClick={() => { setQuery(''); requestAnimationFrame(() => listRef.current?.querySelector(`[data-group="${group}"]`)?.scrollIntoView?.({ block: 'start' })); }} />
            );
          })}
        </div>
      )}
      <label className="emoji-search">
        <Search aria-hidden />
        <LiveInput ref={fieldRef} value={query} placeholder={t(only ? 'emoji.search.these' : 'emoji.search')} aria-label={t(only ? 'emoji.search.these' : 'emoji.search')} spellCheck={false} role="combobox" aria-expanded="true"
               aria-autocomplete="list" aria-controls={id} aria-activedescendant={now === null ? undefined : `${id}-${now}`}
               onValueChange={words => { setQuery(words); setMarked(null); if (listRef.current) listRef.current.scrollTop = 0; }} />
      </label>
      <div ref={listRef} id={id} className="emoji-list" role="listbox" aria-label={label}
           onPointerMove={event => { const to = at(event.target); if (to !== null && to !== now) setMarked(to); }}
           onClick={event => { const emoji = emojiAt(at(event.target)); if (emoji) take(emoji, event.shiftKey); }}>
        {!all && !only && <p className="emoji-none" role="status">{t('emoji.loading')}</p>}
        {all && count === 0 && <p className="emoji-none" role="status">{t('emoji.none')}</p>}
        {sections.map(section => (
          <div key={section.id} role="group" aria-label={section.title} data-group={section.id} className="emoji-section" style={{ '--rows': Math.ceil(section.emoji.length / PER_ROW) } as React.CSSProperties}>
            {!only && <h3 aria-hidden>{section.title}</h3>}
            <Cells section={section} tone={only ? 0 : tone} isChosen={isChosen} id={id}
                   now={now !== null && now >= section.from && now < section.from + section.emoji.length ? now : null} />
          </div>
        ))}
      </div>
      {note && <p className="emoji-note">{note}</p>}
      {!only && (
        <div className="emoji-foot">
          {tones ? (
            <span className="emoji-tones" role="radiogroup" aria-label={t('emoji.tone')}>
              {[0, 1, 2, 3, 4, 5].map(value => (
                <button key={value} type="button" role="radio" aria-checked={value === tone} className="emoji-cell" {...named(t(`emoji.tone.${value}`))}
                        onClick={() => { setEmojiTone(value); setTones(false); fieldRef.current?.focus(); }}>{toned(HAND, value)}</button>
              ))}
            </span>
          ) : (
            <>
              <span className="emoji-shown" aria-hidden>{shown && <><span>{toned(shown, tone)}</span><span className="emoji-name">{shown.name}</span></>}</span>
              <button type="button" className="emoji-tone" data-testid="emoji-tone" aria-haspopup="true" onClick={() => setTones(true)}>
                <span>{t('emoji.tone')}</span><span aria-hidden>{toned(HAND, tone)}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
