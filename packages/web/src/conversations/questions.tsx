/**
 * A bot's question is a message with buttons, and nothing is fixed over the
 * composer (v0.8.5). So the page knows which questions the owner has in front
 * of them, and a pill over the composer speaks of all the others, wherever
 * they are: scrolled away, in a closed thread, not loaded, behind a pane that
 * covers the messages. The head says it all the time. What only the bot of a DM
 * knows stands in no message, but on a card in the tab "Tasks" of its page; the
 * pill leads there, too.
 *
 * It errs one way only: a question whose buttons are not known to be on the
 * screen is not seen.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CircleAlert } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { taskDecisionTarget } from './decision-actions.js';
import type { DecisionTarget } from './decision-answers.js';
import type { ConversationMessage, TaskProjection } from './shared-types.js';

/** Of its buttons, so much is on the screen when the question counts as seen. */
const SHOWN = 0.6;

/** Where a question's buttons stand: in the messages, or in the pane beside. */
type Place = 'messages' | 'pane';
export interface QuestionsWatch {
  /** `card`: on a card in the tab "Tasks", not in a message. */
  watch(id: string, buttons: HTMLElement, card?: boolean): () => void;
}
export interface SeenQuestions extends Readonly<Record<Place, ReadonlySet<string>>> {
  /** The bot's cards on its page, and whether the owner sees each. */
  cards: ReadonlyMap<string, boolean>;
}

export const QuestionsContext = createContext<QuestionsWatch | null>(null);

/** The composer of a thread stands in its scroller, over what scrolls behind it. */
const dockOf = (scroller: Element | null) => scroller?.querySelector<HTMLElement>('.cv-thread-dock') ?? null;

/** Watches the buttons of every question on the page: which ones the owner sees. */
export function useQuestionsWatch(): { watch: QuestionsWatch; seen: SeenQuestions } {
  const [seen, setSeen] = useState<SeenQuestions>({ messages: new Set(), pane: new Set(), cards: new Map() });
  const shown = useRef(new Map<HTMLElement, { id: string; place: Place }>());
  const cards = useRef(new Map<HTMLElement, string>());
  const watch = useMemo<QuestionsWatch>(() => {
    const say = () => {
      const next = { messages: new Set<string>(), pane: new Set<string>(), cards: new Map<string, boolean>() };
      for (const [buttons, { id, place }] of shown.current) if (!cards.current.has(buttons)) next[place].add(id);
      for (const [buttons, id] of cards.current) next.cards.set(id, shown.current.has(buttons));
      setSeen(next);
    };
    return {
      watch(id, buttons, card = false) {
        if (card) { cards.current.set(buttons, id); say(); }
        const leaves = () => {
          const known = cards.current.delete(buttons);
          if (shown.current.delete(buttons) || known) say();
        };
        if (typeof IntersectionObserver === 'undefined') return leaves;
        const scroller = buttons.closest('.cv-thread-body, .cv-scroll');
        const dock = dockOf(scroller);
        const place: Place = buttons.closest('.right-pane') ? 'pane' : 'messages';
        let eye: IntersectionObserver | null = null;
        const look = () => {
          eye?.disconnect();
          eye = new IntersectionObserver(entries => {
            const last = entries[entries.length - 1];
            const sees = Boolean(last?.isIntersecting && last.intersectionRatio >= SHOWN);
            if (sees === shown.current.has(buttons)) return;
            if (sees) shown.current.set(buttons, { id, place }); else shown.current.delete(buttons);
            say();
          }, { root: scroller, rootMargin: `0px 0px -${dock?.offsetHeight ?? 0}px 0px`, threshold: [0, SHOWN, 1] });
          eye.observe(buttons);
        };
        look();
        // The composer grows with its text: what it covers is not seen.
        const grows = dock && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(look) : null;
        if (dock) grows?.observe(dock);
        return () => {
          eye?.disconnect();
          grows?.disconnect();
          leaves();
        };
      },
    };
  }, []);
  return { watch, seen };
}

/** Puts a question's buttons under watch while they are on the page. */
export function useWatchedQuestion(id: string, open: boolean, card = false) {
  const questions = useContext(QuestionsContext);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => (open && questions && ref.current ? questions.watch(id, ref.current, card) : undefined), [questions, id, open, card]);
  return ref;
}

/** The ids a task's question goes by, in its message and with its Worker: one question all the same. */
export const questionIds = (task: { decision?: { occurrenceId: string } | null | undefined; ownerDecision?: { occurrenceId: string } | null | undefined }): string[] =>
  [task.ownerDecision?.occurrenceId, task.decision?.occurrenceId].filter((id): id is string => !!id);

/** The tasks whose question waits in this conversation. The DM of a bot lists
 *  what it does in channels too; a question of those counts, and is asked, there. */
export const askedIn = (channelId: string, tasks: readonly TaskProjection[]): TaskProjection[] =>
  tasks.filter(task => {
    const places = [task.origin?.channelId, taskDecisionTarget(task)?.channelId].filter(Boolean);
    return places.length === 0 || places.includes(channelId);
  });

/** The questions that stand in messages and belong to no task: a bot asks without a job too. */
export function askedInMessages(messages: Iterable<ConversationMessage>, tasks: readonly TaskProjection[]): TaskProjection[] {
  const known = new Set(tasks.flatMap(questionIds));
  const found = new Map<string, TaskProjection>();
  for (const { decision } of messages) {
    if (!decision?.target || known.has(decision.occurrenceId)) continue;
    found.set(decision.occurrenceId, { taskId: decision.occurrenceId, title: '', status: 'open', origin: null, workers: [], decision: null, ownerResolution: null, ownerDecision: { ...decision, target: decision.target } });
  }
  return [...found.values()];
}

export interface OpenQuestions {
  /** So many wait for the owner in this conversation. */
  waiting: number;
  /** Of those, so many are not in front of them. */
  hidden: number;
}

/**
 * The conversation's own count (`needsYou`, the Host's) less the questions that
 * were answered here, and never less than those known to be open: the count and
 * the tasks are read one after the other, and one of the two may fail. Then, in
 * a DM, what its bot has waiting (waiting.ts). A Host that says neither still
 * says which bots wait (`phases`).
 *
 * The same question may be in both, so the larger one counts.
 */
export function openQuestions({ needsYou, tasks, seen, answered, bot, phases }: {
  needsYou: number;
  tasks: readonly TaskProjection[];
  /** On the screen, and not under a pane. */
  seen: ReadonlySet<string>;
  answered: (occurrenceId: string) => boolean;
  /** What the DM's bot has waiting. */
  bot: number;
  phases: number;
}): OpenQuestions {
  let open = 0;
  let settled = 0;
  let inFront = 0;
  for (const task of tasks) {
    const ids = questionIds(task);
    if (ids.length === 0) continue;
    if (ids.some(answered)) { settled += 1; continue; }
    open += 1;
    if (ids.some(id => seen.has(id))) inFront += 1;
  }
  const nothingSaid = needsYou === 0 && open + settled === 0;
  const waiting = Math.max(needsYou - settled, open, bot, nothingSaid ? phases : 0);
  return { waiting, hidden: Math.max(0, waiting - inFront) };
}

/** Where the next question is, of those that are not to be skipped. */
export type QuestionPlace = { kind: 'message'; target: DecisionTarget } | { kind: 'thread'; rootId: string } | { kind: 'worker'; sessionId: string };

export function questionPlace(tasks: readonly TaskProjection[], skip: (occurrenceId: string) => boolean): QuestionPlace | null {
  const next = tasks.find(task => { const ids = questionIds(task); return ids.length > 0 && !ids.some(skip); });
  return next ? placeOf(next) : null;
}

function placeOf(next: TaskProjection): QuestionPlace | null {
  const target = taskDecisionTarget(next);
  if (target) return { kind: 'message', target };
  if (next.origin) return { kind: 'thread', rootId: next.origin.rootId };
  return next.decision ? { kind: 'worker', sessionId: next.decision.sessionId } : null;
}

/**
 * Where a conversation leads somebody to what waits in it: first a question in
 * it that they don't see, then the cards on its bot's page (null), and only then away
 * from it, to a question of its tasks that was asked in another conversation.
 * With all of them seen the first one, for the sign in the head leads somewhere.
 */
export function nextQuestion({ channelId, tasks, seen, answered, bot }: {
  channelId: string; tasks: readonly TaskProjection[]; seen: ReadonlySet<string>; answered: (occurrenceId: string) => boolean; bot: number;
}): QuestionPlace | null {
  const away = (task: TaskProjection) => { const target = taskDecisionTarget(task); return target !== null && target.channelId !== channelId; };
  const here = askedIn(channelId, tasks).filter(task => !away(task));
  return questionPlace(here, id => answered(id) || seen.has(id))
    ?? (bot > 0 ? null : questionPlace([...here, ...askedIn(channelId, tasks), ...tasks], answered));
}

const fill = (template: string, n: number) => template.replace('{n}', String(n));
export const needsWords = (t: (key: string) => string, n: number) => fill(t(n === 1 ? 'conversations.needs.one' : 'conversations.needs.many'), n);

/**
 * What floats over the end of the messages, in the middle: a question that is
 * not seen, and new messages below. With `up`, a pill at the top: new messages
 * further up.
 */
export function NeedsPill({ n, onGo }: { n: number; onGo: () => void }) {
  const t = useT();
  return (
    <button type="button" className="cv-pill cv-pill-needs" data-testid="needs-pill" onClick={onGo}>
      <CircleAlert aria-hidden /><span role="status">{needsWords(t, n)}</span>
    </button>
  );
}

export function NewPill({ up, onGo }: { up?: boolean; onGo: () => void }) {
  const t = useT();
  const Arrow = up ? ArrowUp : ArrowDown;
  return (
    <button type="button" className="cv-pill cv-pill-new" data-testid={up ? 'new-above' : 'new-below'} onClick={onGo}>
      <Arrow aria-hidden /><span role="status">{t('im.timeline.newMessages')}</span>
    </button>
  );
}
