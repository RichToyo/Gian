/**
 * The one menu that opens while you type (v0.8.5): `@` for people, bots and
 * files, `/` for commands, `:` for emoji. Each place gives its own sources; how
 * the list looks, where it stands and what the keys do is the same everywhere.
 *
 * Two rules from #130 and from what people expect:
 * - a key works on the text on screen, also when the list hasn't been drawn
 *   for it yet;
 * - Enter never puts in a person, a file or an emoji that was not in the list
 *   on screen. Then it does what it does without a list: it sends.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { $isCodeNode } from '@lexical/code-core';
import {
  $createTextNode, $getNodeByKey, $getRoot, $getSelection, $isRangeSelection, $isTextNode, COMMAND_PRIORITY_CRITICAL, KEY_ARROW_DOWN_COMMAND, KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND, KEY_ESCAPE_COMMAND, KEY_TAB_COMMAND, type LexicalEditor, type TextNode,
} from 'lexical';
import type { ComposerReferenceSegment } from '@gian/shared';
import { cx } from '../../ui/cx.js';
import { pageZoom } from '../../ui/place.js';
import { KeyHelp, tip } from '../../ui/index.js';
import { $createReferenceNode } from './reference-node.js';
import { highlightMatch } from './highlight-match.js';
import { ofInputMethod } from '../../ui/LiveInput.js';

export interface SuggestItem {
  key: string;
  title: string;
  /** Quiet words after it: a path, what a command does. */
  detail?: string | undefined;
  /** At the right end: the Gian a bot lives on. */
  hint?: string | undefined;
  picture: ReactNode;
  /** The title it stands under. */
  group?: string | undefined;
  /** Listed, but not to be picked. */
  disabled?: boolean | undefined;
  tip?: string | undefined;
  testId?: string | undefined;
}

/** What takes the place of the typed letters: words, a chip, or nothing. */
export type SuggestPick = string | Omit<ComposerReferenceSegment, 'type'> | null;

export interface SuggestSource<Item extends SuggestItem = SuggestItem> {
  id: string;
  /** The list's name for a screen reader. */
  label: string;
  /** What is looked for, if the text before the caret asks for this list: the
   *  letters after the sign, and how many of the text's belong to it. `whole`
   *  is everything in the box. */
  match: (before: string, whole: string) => { query: string; length: number } | null;
  /** The list, now or later; null while it can't say. */
  items: (query: string) => readonly Item[] | Promise<readonly Item[]>;
  /** The words while it loads and when nothing fits. Without them the list only shows with something in it. */
  loading?: string | undefined;
  empty?: string | undefined;
  /** Enter takes the first one also before the list was seen, and an empty list keeps Enter: a command only goes into the box. */
  eager?: boolean | undefined;
  /** `afterwards` runs when the box and the draft have it. */
  pick: (item: Item, done: { afterwards: (run: () => void) => void }) => SuggestPick;
}

/** One `@`, `/` or `:` in the box. */
interface Sign { node: string; at: number; char: string }
interface Match { source: SuggestSource; query: string; length: number; sign: Sign; whole: string }
interface Shown { source: SuggestSource; query: string; items: readonly SuggestItem[] | null; index: number }

/** The source the text at the caret asks for. In a read or an update of the editor. */
function $match(sources: readonly SuggestSource[]): Match | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
  const node = selection.anchor.getNode();
  if (!$isTextNode(node) || node.hasFormat('code') || node.getParents().some($isCodeNode)) return null;
  const before = node.getTextContent().slice(0, selection.anchor.offset);
  // A sign right after a chip or another format is not at the start of a word.
  const joined = $isTextNode(node.getPreviousSibling()) ? node.getPreviousSibling()!.getTextContent().slice(-1) : '';
  const whole = $getRoot().getTextContent();
  for (const source of sources) {
    const found = source.match(joined + before, whole);
    if (found && found.length <= before.length) {
      const at = before.length - found.length;
      return { source, whole, ...found, sign: { node: node.getKey(), at, char: before[at]! } };
    }
  }
  return null;
}

/** Where the list stays closed. Closed by Escape or a press elsewhere: as long
 *  as the text stays as it is. After a pick: for all that comes behind that
 *  sign, so "@Inbox" that was picked doesn't offer "Inbox Two" for the words
 *  after it. */
interface Closed { sign: Sign; whole?: string }
const isClosed = (closed: Closed | null, { sign, whole }: Match): boolean => closed !== null
  && closed.sign.node === sign.node && closed.sign.at === sign.at && (closed.whole ?? whole) === whole;
/** Whether the sign of a pick is still in the text. */
function $stands({ node, at, char }: Sign): boolean {
  const text = $getNodeByKey(node);
  return $isTextNode(text) && text.getTextContent()[at] === char;
}

/** Takes the typed letters out and puts the pick in, with a space after it. */
function $insert(length: number, pick: SuggestPick): void {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return;
  const node = selection.anchor.getNode() as TextNode;
  const end = selection.anchor.offset;
  if (pick === null || typeof pick === 'string') {
    node.spliceText(end - length, length, pick ? `${pick} ` : '', true);
    return;
  }
  node.select(end - length, end);
  const chip = $createReferenceNode(pick);
  const space = $createTextNode(' ');
  const at = $getSelection();
  if (!$isRangeSelection(at)) return;
  at.insertNodes([chip, space]);
  space.selectEnd();
}

const WIDTH = 540;
const GAP = 4;
const EDGE = 8;

/** Over the box, as wide as it, while the box moves and grows. */
function useOverBox(editor: LexicalEditor, open: boolean): { left: number; bottom: number; width: number; maxHeight: number } | null {
  const [place, setPlace] = useState<{ left: number; bottom: number; width: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    const box = editor.getRootElement()?.closest<HTMLElement>('.composer') ?? editor.getRootElement();
    if (!box) return;
    const measure = () => {
      const rect = box.getBoundingClientRect();
      const zoom = pageZoom();
      const next = {
        left: rect.left / zoom, width: Math.min(WIDTH, rect.width / zoom),
        bottom: (window.innerHeight - rect.top) / zoom + GAP, maxHeight: Math.max(96, rect.top / zoom - GAP - EDGE),
      };
      setPlace(previous => (previous && (Object.keys(next) as Array<keyof typeof next>).every(key => previous[key] === next[key]) ? previous : next));
    };
    measure();
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    resize?.observe(box);
    window.addEventListener('resize', measure);
    return () => { resize?.disconnect(); window.removeEventListener('resize', measure); };
  }, [editor, open]);
  return place;
}

/** `sources`: the same list as long as nothing in it changed. */
export function SuggestPlugin({ sources }: { sources: readonly SuggestSource[] }) {
  const [editor] = useLexicalComposerContext();
  const id = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  // What is on screen, from the moment it is: an effect after the paint would
  // lose the arrow key that is pressed in between.
  const seen = useRef<Shown | null>(null);
  useLayoutEffect(() => { seen.current = shown; }, [shown]);
  const latest = useRef(sources);
  latest.current = sources;
  const closed = useRef<Closed | null>(null);
  /** Counts the lists asked for, so an old answer never replaces a newer one. */
  const asked = useRef(0);
  /** The one that hasn't been answered yet. */
  const waiting = useRef<{ source: string; query: string } | null>(null);

  const $show = useCallback(() => {
    const match = $match(latest.current);
    if (closed.current && (!$stands(closed.current.sign) || (match && !isClosed(closed.current, match)))) closed.current = null;
    const turn = asked.current += 1;
    waiting.current = null;
    if (!match || isClosed(closed.current, match)) { setShown(null); return; }
    const { source, query } = match;
    const put = (items: readonly SuggestItem[] | null, fresh = true) => setShown(previous => {
      if (items?.length === 0 && source.empty === undefined) return null;
      if (items === null && source.loading === undefined) return null;
      // The rows of the letters before stay until the new ones are there.
      if (!fresh && previous?.source.id === source.id) return previous;
      const asBefore = previous?.source.id === source.id && previous.query === query;
      if (!asBefore || previous.index === 0) return { source, query, items, index: 0 };
      // A row somebody went to stays chosen, wherever the new list has it.
      const kept = items?.findIndex(row => row.key === previous.items?.[previous.index]?.key) ?? -1;
      return { source, query, items, index: kept >= 0 ? kept : previous.index < (items?.length ?? 0) ? previous.index : 0 };
    });
    const found = source.items(query);
    if (!(found instanceof Promise)) { put(found); return; }
    put(null, false);
    waiting.current = { source: source.id, query };
    const answer = (items: readonly SuggestItem[]) => {
      if (turn !== asked.current) return;
      waiting.current = null;
      put(items);
    };
    found.then(answer, () => answer([]));
  }, []);

  // The list follows the text; a source that changed (its commands arrived) is asked again.
  const refresh = useCallback(() => editor.getEditorState().read($show), [editor, $show]);
  useEffect(() => refresh(), [refresh, sources]);
  useEffect(() => editor.registerUpdateListener(({ editorState }) => {
    if (editor.isComposing()) return;
    editorState.read($show);
  }), [editor, $show]);

  /** Puts a row in. From a key, the change is part of the key's own step. */
  const pick = useCallback((source: SuggestSource, item: SuggestItem) => {
    if (item.disabled) return;
    const later: Array<() => void> = [];
    editor.update(() => {
      const match = $match([source]);
      if (!match) return;
      closed.current = { sign: match.sign };
      $insert(match.length, source.pick(item, { afterwards: run => { later.push(run); } }));
    }, {
      discrete: true,
      onUpdate: () => {
        asked.current += 1;
        setShown(null);
        for (const run of later) run();
      },
    });
  }, [editor]);

  useEffect(() => {
    /** What Enter or Tab does with the text as it is now. */
    const accept = (event: KeyboardEvent): boolean => {
      if (ofInputMethod(event) || (event.key === 'Enter' && event.shiftKey)) return false;
      const match = $match(latest.current);
      if (!match || isClosed(closed.current, match)) return false;
      const { source, query } = match;
      const drawn = seen.current?.source.id === source.id ? seen.current : null;
      const modified = event.metaKey || event.ctrlKey || event.altKey;
      if (event.key === 'Enter' && modified) return false;
      let item: SuggestItem | undefined;
      let loading = false;
      if (drawn?.query === query) { item = drawn.items?.[drawn.index]; loading = drawn.items === null; }
      else if (waiting.current?.source === source.id && waiting.current.query === query) loading = drawn !== null;
      else {
        const now = source.items(query);
        if (now instanceof Promise) loading = drawn !== null;
        else if (source.eager) item = now[0];
        else item = drawn?.items?.some(row => row.key === now[0]?.key) ? now[0] : undefined;
      }
      if (item) {
        event.preventDefault();
        if (!event.shiftKey) pick(source, item);
        return true;
      }
      // Nothing to take: Tab stays in the box while the list is open, Enter waits for one that loads.
      if (!source.eager && !loading && !(event.key === 'Tab' && drawn)) return false;
      event.preventDefault();
      return true;
    };
    const step = (delta: 1 | -1) => (event: KeyboardEvent): boolean => {
      const drawn = seen.current;
      if (!drawn || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || ofInputMethod(event)) return false;
      event.preventDefault();
      const count = drawn.items?.length ?? 0;
      if (count) {
        // The next key counts from here, also before this is drawn.
        seen.current = { ...drawn, index: (drawn.index + delta + count) % count };
        setShown(seen.current);
      }
      return true;
    };
    const off = [
      editor.registerCommand(KEY_ENTER_COMMAND, event => (event ? accept(event) : false), COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_TAB_COMMAND, accept, COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_ARROW_DOWN_COMMAND, step(1), COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_ARROW_UP_COMMAND, step(-1), COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_ESCAPE_COMMAND, event => {
        if (!seen.current) return false;
        event.preventDefault();
        event.stopPropagation();
        closed.current = $match(latest.current);
        asked.current += 1;
        setShown(null);
        return true;
      }, COMMAND_PRIORITY_CRITICAL),
    ];
    return () => off.forEach(dispose => dispose());
  }, [editor, pick]);

  const open = shown !== null;
  // A press elsewhere closes it for this text.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (listRef.current?.contains(target) || editor.getRootElement()?.contains(target)) return;
      closed.current = editor.getEditorState().read(() => $match(latest.current));
      setShown(null);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [editor, open]);

  const place = useOverBox(editor, open);
  const now = shown?.items?.length ? `${id}-${shown.index}` : null;
  // The box says which row the keys are on.
  useEffect(() => {
    const root = editor.getRootElement();
    if (!root || !open) return;
    root.setAttribute('aria-controls', id);
    root.setAttribute('aria-expanded', 'true');
    root.setAttribute('aria-haspopup', 'listbox');
    return () => { for (const name of ['aria-controls', 'aria-expanded', 'aria-haspopup', 'aria-activedescendant']) root.removeAttribute(name); };
  }, [editor, id, open]);
  useEffect(() => {
    const root = editor.getRootElement();
    if (now) root?.setAttribute('aria-activedescendant', now); else root?.removeAttribute('aria-activedescendant');
    if (now) document.getElementById(now)?.scrollIntoView?.({ block: 'nearest' });
  }, [editor, now]);

  if (!shown || !place) return null;
  const { source, items, index, query } = shown;
  return createPortal(
    <div ref={listRef} className="ui-menu suggest" data-testid={`suggest-${source.id}`} style={place} onMouseDown={event => event.preventDefault()}>
      <div className="ui-menu-list" id={id} role="listbox" aria-label={source.label}>
        {!items && <div className="ui-menu-note" role="status">{source.loading}</div>}
        {items?.length === 0 && <div className="ui-menu-note" role="status">{source.empty}</div>}
        {items?.map((item, at) => (
          <div key={item.key} role="presentation">
            {item.group && item.group !== items[at - 1]?.group && <div className="ui-menu-head">{item.group}</div>}
            <button type="button" id={`${id}-${at}`} role="option" tabIndex={-1} aria-selected={at === index} aria-disabled={item.disabled || undefined}
                    data-testid={item.testId} className={cx('ui-menu-item', at === index && 'is-now', item.disabled && 'is-off')} {...tip(item.tip)}
                    // Moves, not enters: the list changing under a resting pointer chooses nothing.
                    onPointerMove={() => { if (at !== index) setShown({ ...shown, index: at }); }}
                    onClick={() => pick(source, item)}>
              <span className="ui-menu-picture" aria-hidden>{item.picture}</span>
              <span className="suggest-title">{highlightMatch(item.title, query)}</span>
              {item.detail && <span className="suggest-detail">{item.detail}</span>}
              {item.hint && <span className="ui-menu-hint">{item.hint}</span>}
            </button>
          </div>
        ))}
      </div>
      <KeyHelp />
    </div>,
    document.body,
  );
}
