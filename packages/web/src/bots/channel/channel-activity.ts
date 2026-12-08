/**
 * A bot message's tool and reasoning history in the channel (0.7.3): the
 * same "Worked for…" fold the flat view shows, collapsed by default, under
 * the row of the turn's final message. A turn's items come from the bot
 * conversation's loaded transcript when it has them, else from the Host's
 * bounded context window (a few turns per request), cached per view.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { groupIntoBlocks, transcriptItemIdentity, type RenderableItem } from '@gian/chat-ui';
import type { TranscriptSource } from '@gian/shared/bot-channel';
import type { TranscriptItem } from '../../types.js';
import type { BotChannelAdapter } from './channel-adapter.js';

export type TurnWork = Extract<RenderableItem, { kind: 'turn-work' }>;

export interface TurnFold {
  /** The turn's folded steps; null when it had no tool or reasoning steps. */
  block: TurnWork | null;
  /** The turn's final non-empty assistant message (the flat view's result),
   *  whose row carries the fold. Null when the turn wrote none. */
  anchorId: string | null;
}

export interface TurnActivity {
  /** The fold for a row's turn: undefined while it is not loaded yet. */
  fold(source: TranscriptSource): TurnFold | undefined;
  /** Ask for a row's turn (batched; each turn is read at most once). */
  request(source: TranscriptSource): void;
}

/** The Host's context window reaches this many turns either side. */
const CONTEXT_REACH = 2;

/** Completed turns only: a turn without its end has no settled history. */
function completedTurns(items: readonly TranscriptItem[]): Map<number, TranscriptItem[]> {
  const byTurn = new Map<number, TranscriptItem[]>();
  for (const item of items) {
    const list = byTurn.get(item.turn) ?? [];
    list.push(item);
    byTurn.set(item.turn, list);
  }
  for (const [turn, list] of byTurn) if (!list.some(item => item.kind === 'turn-end')) byTurn.delete(turn);
  return byTurn;
}

export function turnFold(items: readonly TranscriptItem[]): TurnFold {
  const block = groupIntoBlocks([...items], false).find((item): item is TurnWork => item.kind === 'turn-work') ?? null;
  let anchorId: string | null = null;
  for (const item of items) {
    if (item.kind === 'assistant' && item.text.trim()) anchorId = transcriptItemIdentity(item);
  }
  return { block, anchorId };
}

/** Requested turns → the fewest context windows that cover them, each
 *  centred on a requested turn whose id is known. */
export function contextWindows(requested: ReadonlyMap<number, string>): string[] {
  const turns = [...requested.keys()].sort((a, b) => a - b);
  const windows: string[] = [];
  let index = 0;
  while (index < turns.length) {
    const first = turns[index]!;
    let center = first;
    for (const turn of turns) if (turn > center && turn <= first + CONTEXT_REACH) center = turn;
    windows.push(requested.get(center)!);
    while (index < turns.length && turns[index]! <= center + CONTEXT_REACH) index += 1;
  }
  return windows;
}

export function useTurnActivity(adapter: BotChannelAdapter | null, transcript: readonly TranscriptItem[] | undefined): TurnActivity {
  const live = useMemo(() => completedTurns(transcript ?? []), [transcript]);
  const [fetched, setFetched] = useState<ReadonlyMap<number, TranscriptItem[]>>(() => new Map());
  const asked = useRef(new Set<number>());
  const queue = useRef(new Map<number, string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;

  // Another conversation starts empty.
  useEffect(() => {
    setFetched(new Map());
    asked.current = new Set();
    queue.current = new Map();
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [adapter]);

  const flush = useCallback(async () => {
    timer.current = null;
    if (!adapter) return;
    const requested = new Map([...queue.current].filter(([turn]) => !liveRef.current.has(turn)));
    queue.current = new Map();
    for (const turnId of contextWindows(requested)) {
      let items: TranscriptItem[] = [];
      try {
        items = await adapter.turnActivity(turnId);
      } catch {
        // A turn that cannot be read shows no fold (the row stays as is).
      }
      const turns = completedTurns(items);
      setFetched(previous => {
        const next = new Map(previous);
        for (const [turn, list] of turns) next.set(turn, list);
        return next;
      });
    }
    // Anything still missing settles as empty: one read per turn.
    setFetched(previous => {
      const missing = [...requested.keys()].filter(turn => !previous.has(turn));
      if (!missing.length) return previous;
      const next = new Map(previous);
      for (const turn of missing) next.set(turn, []);
      return next;
    });
  }, [adapter]);

  const request = useCallback((source: TranscriptSource) => {
    if (!adapter || liveRef.current.has(source.turn) || asked.current.has(source.turn)) return;
    asked.current.add(source.turn);
    queue.current.set(source.turn, source.turnId);
    if (!timer.current) timer.current = setTimeout(() => { void flush(); }, 0);
  }, [adapter, flush]);

  const folds = useMemo(() => new Map<number, TurnFold>(), [live, fetched]); // eslint-disable-line react-hooks/exhaustive-deps
  const fold = useCallback((source: TranscriptSource): TurnFold | undefined => {
    const cached = folds.get(source.turn);
    if (cached) return cached;
    const items = live.get(source.turn) ?? fetched.get(source.turn);
    if (!items) return undefined;
    const value = turnFold(items);
    folds.set(source.turn, value);
    return value;
  }, [folds, live, fetched]);

  return useMemo(() => ({ fold, request }), [fold, request]);
}
