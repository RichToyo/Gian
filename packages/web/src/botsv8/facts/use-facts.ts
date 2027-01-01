import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemoryClaimStatus } from '../../api.js';
import { useWindowInUse } from '../../window-focus.js';
import { HISTORY, readFacts, whereabouts, type Fact, type FactList } from './facts.js';

export interface FactFilter { words: string; kind: string; scope: string }
export const NO_FILTER: FactFilter = { words: '', kind: '', scope: '' };

export interface FactLists {
  botId: string;
  /** The question these are the answer to. */
  of: string;
  active: FactList;
  /** Replaced, then forgotten; null when it wasn't asked for. With a filter
   *  there are no forgotten ones: they have no words, kind and place any more. */
  history: FactList[] | null;
  /** The Host has no list of the scopes: those of all that was seen here. */
  scopes: readonly string[];
}

/** While somebody types a word. */
const TYPING_MS = 200;

const without = (list: FactList, gone: { has: (id: string) => boolean }): FactList => {
  const facts = list.facts.filter(fact => !gone.has(fact.id));
  return { ...list, facts, total: list.total - (list.facts.length - facts.length) };
};

/**
 * The facts for a filter, read again when the bot has done something or a fact
 * was changed anywhere (`changed`: the bot's Activity as it was read last), when
 * this window comes to the front and on `again`. One question at a time; a
 * change during it asks once more.
 *
 * Every status is a question of its own, with pages of its own: in the Host's
 * one list the history comes after the last page of the facts that count.
 * `more` reads one page more of a status, and the pages before it again, so
 * they fit together.
 *
 * What is forgotten leaves the page at once (`forget`), also when the facts
 * can't be read again or an answer from before is still on its way.
 */
export function useFacts(botId: string, { words, kind, scope }: FactFilter, history: boolean, changed: unknown) {
  const filter = JSON.stringify([botId, words.trim(), kind, scope]);
  const of = `${filter}${history}`;
  const [lists, setLists] = useState<FactLists | null>(null);
  const [failed, setFailed] = useState<{ of: string; why: unknown } | null>(null);
  /** The status somebody waits for another page of. */
  const [adding, setAdding] = useState<MemoryClaimStatus | null>(null);
  const pages = useRef<{ filter: string; of: Partial<Record<MemoryClaimStatus, number>> }>({ filter, of: {} });
  const reader = useRef<() => void>(() => undefined);
  const typed = useRef(words);
  const forgotten = useRef(new Set<string>());
  /** The scope of each fact that was seen. */
  const seen = useRef(new Map<string, string>());

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (pages.current.filter !== filter) pages.current = { filter, of: {} };
    setAdding(null);
    let running = false, more = false;
    const read = async () => {
      if (running) { more = true; return; }
      running = true;
      do {
        more = false;
        try {
          const only = { q: words.trim(), kind, scope }, filtered = Boolean(only.q || kind || scope);
          const statuses = (['active', ...(history ? HISTORY : [])] as const).filter(status => status !== 'forgotten' || !filtered);
          const answers = await Promise.all(statuses.map(status => readFacts(botId, { status, ...only }, pages.current.of[status] ?? 1, signal)));
          if (signal.aborted) return;
          // One that was replaced or forgotten between two of the answers is in both, and the later one is right.
          const [active, ...older] = answers.map((list, index) => (statuses[index] === 'forgotten' ? list
            : without(list, new Set([...forgotten.current, ...answers.slice(index + 1).flatMap(({ facts }) => facts.map(fact => fact.id))]))));
          const withWords = [active!, ...older.slice(0, 1)];
          // These are all there are of a place, or of every one: what was seen there and isn't among them is gone.
          if (!only.q && !kind && withWords.every(list => !list.more)) for (const [id, at] of seen.current) if (!scope || at === scope) seen.current.delete(id);
          for (const fact of withWords.flatMap(({ facts }) => facts)) seen.current.set(fact.id, fact.scope);
          setLists({ botId, of, active: active!, history: history ? older : null, scopes: [...new Set(seen.current.values())] });
          setFailed(null);
        } catch (why) {
          if (signal.aborted) return;
          setFailed({ of, why });
        }
      } while (more);
      running = false;
      setAdding(null);
    };
    reader.current = () => { void read(); };
    const wait = typed.current === words ? 0 : TYPING_MS;
    typed.current = words;
    const timer = setTimeout(reader.current, wait);
    return () => { controller.abort(); clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `of` is all of them.
  }, [of]);

  const again = useCallback(() => { reader.current(); }, []);
  const forget = useCallback((ids: readonly string[]) => {
    for (const id of ids) { forgotten.current.add(id); seen.current.delete(id); }
    setLists(before => before && {
      ...before, active: without(before.active, forgotten.current), scopes: [...new Set(seen.current.values())],
      history: before.history && before.history.map((list, index) => (HISTORY[index] === 'forgotten' ? list : without(list, forgotten.current))),
    });
    reader.current();
  }, []);
  const more = useCallback((status: MemoryClaimStatus, shown: FactList) => {
    pages.current.of[status] = shown.pages + 1;
    setAdding(status);
    reader.current();
  }, []);
  const inUse = useWindowInUse();
  const before = useRef({ changed, inUse });
  useEffect(() => {
    const { changed: was, inUse: wasInUse } = before.current;
    before.current = { changed, inUse };
    // The bot's Activity as it comes for the first time says nothing new. A
    // window in the background reads on: it can stand beside this one, and
    // what was forgotten here may not stay there.
    if ((inUse && !wasInUse) || (was && was !== changed)) again();
  }, [again, changed, inUse]);

  return { lists: lists?.botId === botId ? lists : null, current: lists?.of === of, failed: failed?.of === of ? failed.why : null, again, more, forget, adding };
}

/** Runs `then` when the fact a dialog is open on turns out to be forgotten
 *  somewhere else. It is looked for whenever the facts on the page are
 *  without it; null: nobody wants to know. */
export function useForgotten(botId: string, fact: Fact | null, lists: FactLists | null, then: () => void): void {
  const latest = useRef(then);
  latest.current = then;
  useEffect(() => {
    if (!fact || !lists || lists.active.facts.some(one => one.id === fact.id)) return;
    let gone = false;
    whereabouts(botId, fact).then(now => { if (!gone && now.now === 'forgotten') latest.current(); }, () => undefined);
    return () => { gone = true; };
  }, [botId, fact, lists]);
}
