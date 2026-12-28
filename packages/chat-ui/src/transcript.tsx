import { MarkdownText } from './markdown.js';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { ListTree } from 'lucide-react';
import { useChatUiT } from './i18n.js';
import { ScrollerSelectorContext } from './contexts.js';
import type { ApprovalItem, DiffItem, MsgItem, StatusItem, TranscriptItem, OnApprove } from './types.js';
import { formatElapsed } from './utils.js';
import {
  AgentSpawnRow, ApprovalCard, AssistantMessage, AutoNoticeCard, CommandCard,
  CompactionRow, DiffCard, FileReadCard, FileSearchCard, MinimalErrorCard, ReasoningCard,
  ToolEvent, UserMessage, useStableExpand, WebSearchRow, type MessagePlace,
} from './items.js';
import { AuthorRow, RowActsContext, TranscriptAuthorsContext, type RowAuthor, type TranscriptAuthors } from './authors.js';
import { buttonClass } from './button-class.js';
import { DayLine, dayBoxes, NewLine, NoteRow, RowBar } from './message-row.js';
import { ActsTime, RowActs, rowOf, type RenderRowActs, type RowTarget } from './row-acts.js';
import { transcriptRows, type TranscriptRow } from './transcript-rows.js';
import { TURN_WORK_KINDS, isTurnWorkItem } from './event-feed.js';
import { activeActivityLabel, activitySummary, ActivityFold, latestThought, ThinkingLine, segmentTurnWork } from './turn-activity.js';
import { transcriptItemIdentity } from './identity.js';

/**
 * One stable Turn work boundary (Issue #116). Process events of a turn fold
 * into one block that keeps its key from the first event to the end of the
 * turn, and stands under the message as one line (v0.8.5):
 *
 * - while the turn runs, the line says how long it has been working and what
 *   happens now; when it ends, how long it took and how it went (worked,
 *   failed, stopped). The line stays where it is, closed or open as it was;
 * - it opens IN PLACE, in the chat: a line per stretch of thinking ("Thinking",
 *   then "Thought for 8s") and one per stretch of tool work ("Read files and
 *   ran a command"), a thinking line to its trace, a work line to its rows, a
 *   row to its detail. Nothing opens in a side panel;
 * - providers normally emit the answer before `turn-end`, so the grouping puts
 *   the boundary at the turn's last non-empty assistant message, and
 *   `transcriptRows` puts it under that;
 * - a dangling idle turn stays flat history.
 *
 * Fold rules (docs/work-items/transcript-redesign-acd.md §3):
 * - tool / command / diff / file-read / file-search / web-search / reasoning
 *   / agent-spawn / auto-notice / compaction rows and RESOLVED approvals
 *   fold (resolved approvals render as `.approval-line` rows in the body);
 * - PENDING approvals/questions stay inline after the boundary;
 * - user/assistant messages, status and errors remain outside details;
 * - a turn with no process events gets no work boundary, unless it was
 *   stopped: then the line says only that.
 */
export type TurnWorkState = 'working' | 'worked' | 'failed' | 'stopped';

export type RenderableItem =
  | TranscriptItem
  | {
    kind: 'turn-work';
    id: string;
    turn: number;
    items: TranscriptItem[];
    actions: number;
    startTs: number;
    endTs?: number;
    ts: number;
    state: TurnWorkState;
  };

export function terminalState(items: TranscriptItem[], turn: number, end: StatusItem): 'worked' | 'failed' | 'stopped' {
  // What the Host said of the end counts: a turn can go on after an error.
  if (end.outcome) return end.outcome;
  const error = items.find(item => item.turn === turn && item.kind === 'error');
  if (!error || error.kind !== 'error') return 'worked';
  // Its own name for it, else (an older record) its words.
  if (error.code) return error.code === 'CANCELLED' ? 'stopped' : 'failed';
  return /interrupt|cancel|stopp/i.test(error.text) ? 'stopped' : 'failed';
}

const endsByError = new WeakMap<TranscriptItem, StatusItem>();

/** Ends the turns whose last word is an error. The Host sends the same event
 *  for a turn that failed, with no other end, and for trouble on the way, after
 *  which the turn goes on: only what follows tells them apart. So the last turn
 *  has no such end while the agent works (`live`). */
export function withTurnEnds(items: TranscriptItem[], live: boolean): TranscriptItem[] {
  const last = new Map<number, TranscriptItem>();
  const ended = new Set<number>();
  let latest = -Infinity;
  let errors = false;
  for (const item of items) {
    if (item.kind === 'turn-end') ended.add(item.turn);
    else last.set(item.turn, item);
    if (item.kind === 'error') errors = true;
    if (item.turn > latest) latest = item.turn;
  }
  if (!errors) return items;
  const open = (item: TranscriptItem): boolean => item.kind === 'error' && last.get(item.turn) === item
    && !ended.has(item.turn) && !(live && item.turn === latest);
  if (!items.some(open)) return items;
  return items.flatMap(item => {
    if (!open(item)) return [item];
    let end = endsByError.get(item);
    if (!end) {
      end = { kind: 'turn-end', id: `failed:${item.id}`, text: `Turn ${item.turn} · complete`, ts: item.ts, turn: item.turn };
      endsByError.set(item, end);
    }
    return [item, end];
  });
}

/** Successful terminal Turns treat their last non-empty assistant message as
 * the result. Besides owning Copy and the per-turn actions, that result is
 * the render anchor that keeps Worked between process prose and result prose
 * even when the Provider emits `turn-end` afterwards (the normal Codex
 * ordering). */
export function terminalResultByTurn(
  items: TranscriptItem[],
  endByTurn: ReadonlyMap<number, StatusItem>,
): Map<number, string> {
  const result = new Map<number, string>();
  const workedTurns = new Set<number>();
  for (const [turn, end] of endByTurn) {
    if (terminalState(items, turn, end) === 'worked') workedTurns.add(turn);
  }
  for (const item of items) {
    if (item.kind === 'assistant' && item.text.trim().length > 0 && workedTurns.has(item.turn)) {
      result.set(item.turn, transcriptItemIdentity(item));
    }
  }
  return result;
}

export function groupIntoBlocks(all: TranscriptItem[], live: boolean): RenderableItem[] {
  const items = withTurnEnds(all, live);
  const endByTurn = new Map<number, StatusItem>();
  const lastIndexByTurn = new Map<number, number>();
  for (const it of items) {
    if (it.kind === 'turn-end' && !endByTurn.has(it.turn)) endByTurn.set(it.turn, it);
  }
  const resultByTurn = terminalResultByTurn(items, endByTurn);
  items.forEach((item, index) => lastIndexByTurn.set(item.turn, index));

  const foldablesByTurn = new Map<number, TranscriptItem[]>();
  const pendingByTurn = new Map<number, ApprovalItem[]>();
  const skip = new Set<TranscriptItem>();
  const firstPendingIndexByTurn = new Map<number, number>();
  const pushTo = (map: Map<number, TranscriptItem[]>, turn: number, it: TranscriptItem) => {
    const list = map.get(turn) ?? [];
    list.push(it);
    map.set(turn, list);
  };
  items.forEach((it, index) => {
    if (!endByTurn.has(it.turn)) {
      if (live && isTurnWorkItem(it)) {
        pushTo(foldablesByTurn, it.turn, it);
        skip.add(it);
      } else if (live && it.kind === 'approval' && it.status === 'pending') {
        if (!firstPendingIndexByTurn.has(it.turn)) firstPendingIndexByTurn.set(it.turn, index);
      }
      return;
    }
    if (TURN_WORK_KINDS.has(it.kind)) {
      pushTo(foldablesByTurn, it.turn, it);
      skip.add(it);
    } else if (it.kind === 'approval') {
      if (it.status === 'pending') pushTo(pendingByTurn, it.turn, it);
      else pushTo(foldablesByTurn, it.turn, it); // resolved → `.approval-line`
      skip.add(it);
    }
  });

  const out: RenderableItem[] = [];
  const makeBlock = (
    turn: number,
    state: TurnWorkState,
    end?: StatusItem,
    renderAnchor?: TranscriptItem,
  ) => {
    const foldables = foldablesByTurn.get(turn) ?? [];
    const pendings = pendingByTurn.get(turn) ?? [];
    if (foldables.length === 0 && state !== 'stopped') return null;
    const startTs = Math.min(...(foldables.length > 0 ? [...foldables, ...pendings] : items.filter(item => item.turn === turn)).map(item => item.ts));
    const ts = renderAnchor?.ts
      ?? end?.ts
      ?? Math.max(...items.filter(item => item.turn === turn).map(item => item.ts));
    return {
      kind: 'turn-work' as const,
      id: `turnwork_${turn}_${foldables[0]?.id ?? 'none'}`,
      turn,
      items: foldables,
      actions: foldables.length + pendings.length,
      startTs,
      ...(end ? { endTs: end.ts } : {}),
      ts,
      state,
    };
  };
  items.forEach((it, index) => {
    const end = endByTurn.get(it.turn);
    const resultId = resultByTurn.get(it.turn);
    const terminalAnchor = resultId
      ? transcriptItemIdentity(it) === resultId
      : end !== undefined && it === end;
    if (end && terminalAnchor) {
      const block = makeBlock(it.turn, terminalState(items, it.turn, end), end, it);
      if (block) out.push(block);
      out.push(...(pendingByTurn.get(it.turn) ?? []));
      if (!skip.has(it)) out.push(it);
      return;
    }

    if (!end && live) {
      const firstPendingIndex = firstPendingIndexByTurn.get(it.turn);
      const anchorIndex = firstPendingIndex ?? lastIndexByTurn.get(it.turn);
      if (anchorIndex === index) {
        const block = makeBlock(it.turn, 'working');
        if (firstPendingIndex === index) {
          if (block) out.push(block);
          if (!skip.has(it)) out.push(it);
        } else {
          if (!skip.has(it)) out.push(it);
          if (block) out.push(block);
        }
        return;
      }
    }

    if (!skip.has(it)) {
      out.push(it);
      return;
    }
  });
  return out;
}

/** Distance from the bottom (px) within which the scroll-follow stays pinned. */
export const AT_BOTTOM_PX = 40;
const LOAD_OLDER_TOP_PX = 80;

/** Everything an item render needs besides the item itself. */
export interface RenderItemContext extends MessagePlace {
  onApprove: OnApprove;
  turnCompleted?: boolean;
  /** Host-app in-flight signal for an approval.resolve mutation; drives the
   *  card's disabled/resolving state. Defaults to false. */
  isApprovalResolving?: (approvalId: string) => boolean;
}

/** An outside event in a conversation: a small tag, the Agent's logo, and one
 *  line of what happened. With a target it leads to that session. */
export function EventNote({ item, testId = 'event-line' }: { item: StatusItem; testId?: string }) {
  return (
    <NoteRow
      className="cv-event"
      data-testid={testId}
      sign={item.icon && (
        <span className="event-icon" aria-hidden="true">
          <img className="event-icon-light" src={item.icon.light} alt="" />
          <img className="event-icon-dark" src={item.icon.dark} alt="" />
        </span>
      )}
      {...(item.targetSessionId ? { 'data-target-session': item.targetSessionId, role: 'button', tabIndex: 0 } : {})}
    >
      {item.tag && <span className="event-tag">{item.tag}</span>}
      <span className="event-text"><MarkdownText linksOnly>{item.text}</MarkdownText></span>
    </NoteRow>
  );
}

/** The pure default item renderer: DTO + callbacks in, presentation out.
 *  Host apps with their own send/approval tracking (Gian Web's operation
 *  layer) pass a `renderItem` override to `Transcript` that wraps the user
 *  and approval cases and delegates everything else here. */
export function renderChatItem(item: TranscriptItem, ctx: RenderItemContext): ReactNode {
  const identity = transcriptItemIdentity(item);
  switch (item.kind) {
    case 'user':
      return <UserMessage key={identity} item={item} continued={ctx.continued} via={ctx.via} translation={ctx.translation} />;
    case 'assistant':
      return <AssistantMessage key={identity} item={item} continued={ctx.continued} via={ctx.via} translation={ctx.translation} />;
    case 'reasoning':
      return <ReasoningCard key={identity} item={item} />;
    case 'tool':
      return <ToolEvent key={identity} item={item} turnCompleted={ctx.turnCompleted} />;
    case 'approval':
      return (
        <ApprovalCard
          key={identity}
          item={item}
          onApprove={ctx.onApprove}
          resolving={ctx.isApprovalResolving?.(item.approvalId) ?? false}
        />
      );
    case 'diff':
      return <DiffCard key={identity} item={item} />;
    case 'turn-start':
      // Hidden per design (PR5/A1) — TURN N dividers removed from transcript UI.
      // Data still flows through items[] / DB; only the visual divider is suppressed.
      return null;
    case 'turn-end':
      return null; // Skip, separator already shown by next turn-start
    case 'error':
      return <TranscriptErrorCard key={identity} item={item} />;
    case 'status':
      return item.tag
        ? <EventNote key={identity} item={item} />
        : <NoteRow key={identity} className="cv-event" data-testid="status-line"><span className="event-text">{item.text}</span></NoteRow>;
    case 'compaction':
      return <CompactionRow key={identity} item={item} />;
    case 'command':
      return <CommandCard key={identity} item={item} turnCompleted={ctx.turnCompleted} />;
    case 'file-read':
      return <FileReadCard key={identity} item={item} />;
    case 'file-search':
      return <FileSearchCard key={identity} item={item} />;
    case 'web-search':
      return <WebSearchRow key={identity} item={item} />;
    case 'agent-spawn':
      return <AgentSpawnRow key={identity} item={item} turnCompleted={ctx.turnCompleted} />;
    case 'auto-notice':
      return <AutoNoticeCard key={identity} item={item} />;
  }
}

/** Turn failed / session error. */
function TranscriptErrorCard({ item }: { item: StatusItem }) {
  const t = useChatUiT();
  return <MinimalErrorCard label={t('transcript.turnFailed')}>{item.text}</MinimalErrorCard>;
}

function useTurnWorkNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

const countWords = (t: ReturnType<typeof useChatUiT>, one: 'transcript.steps.one' | 'transcript.steps.files.one', many: 'transcript.steps.many' | 'transcript.steps.files.many', n: number) =>
  t(n === 1 ? one : many).replace('{n}', String(n));

type TurnWork = Extract<RenderableItem, { kind: 'turn-work' }>;

/** A turn that runs. False: its steps are the one line that says what happens
 *  now, closed until somebody opens it. True: they stand open under that line
 *  while it runs, and fold when it ends. */
const STEPS_OPEN_WHILE_RUNNING = false;

/** The steps of a turn as one line under the message, and under that line,
 *  once it is opened, all of them. */
export const TurnWorkBlock = memo(function TurnWorkBlock({
  block,
  renderInlineEventDetails,
}: {
  block: TurnWork;
  /** Replaces the default in-place row (host apps with their own row). */
  renderInlineEventDetails?: ((item: TranscriptItem) => ReactNode) | undefined;
}) {
  const t = useChatUiT();
  const live = block.state === 'working';
  // Closed at first; what somebody opened stays open to the end and after it.
  const running = useStableExpand(true);
  const line = useStableExpand(false);
  const { open, toggle } = STEPS_OPEN_WHILE_RUNNING && live ? running : line;
  const segments = useMemo(
    () => segmentTurnWork(block.items, block.endTs),
    [block.items, block.endTs],
  );
  const now = useTurnWorkNow(live);
  const elapsed = formatElapsed((block.endTs ?? now) - block.startTs);
  const files = new Set(block.items.flatMap(item => (item.kind === 'diff' ? (item as DiffItem).files.map(file => file.path) : []))).size;
  const count = [
    countWords(t, 'transcript.steps.one', 'transcript.steps.many', block.actions),
    ...(files > 0 ? [countWords(t, 'transcript.steps.files.one', 'transcript.steps.files.many', files)] : []),
  ].join(', ');
  const state = t(`transcript.turnsum.${block.state}.for`).replace('{time}', elapsed);
  // Opening a turn with a single stretch leaves nothing to choose between:
  // it shows what that stretch holds straight away.
  const soleStep = !live && segments.length === 1;
  const last = segments[segments.length - 1];
  if (block.actions === 0) return <p className="cv-work-end" data-testid="turn-work" data-state={block.state}>{state}</p>;
  const doing = live && last ? (last.kind === 'thinking'
    ? [t('transcript.thinking.live'), latestThought(last.items)].filter(Boolean).join(': ')
    : activeActivityLabel(last.items[last.items.length - 1]!, t) ?? activitySummary(last.items, t)) : null;
  return (
    <div className="turn-work-block" data-testid="turn-work" data-state={block.state} data-open={open ? 'true' : undefined}>
      <RowBar
        testId="turn-work-bar"
        expanded={open}
        state={block.state}
        onOpen={toggle}
        lead={<span className="cv-tl-tool" aria-hidden><ListTree /></span>}
        count={count}
        last={<><span className="cv-tl-state">{state}</span>{doing && <span className="cv-tl-now">{doing}</span>}</>}
        go={t(open ? 'transcript.steps.hide' : 'transcript.steps.show')}
      />
      {open && (
        <div className="turn-work-steps" data-testid="turn-work-preview">
          {segments.map((segment, index) => {
            const latest = live && index === segments.length - 1;
            return segment.kind === 'thinking'
              ? <ThinkingLine key={segment.id} segment={segment} live={latest} defaultOpen={soleStep} />
              : (
                <ActivityFold
                  key={segment.id}
                  segment={segment}
                  live={latest}
                  turnLive={live}
                  renderRow={renderInlineEventDetails}
                  defaultOpen={soleStep}
                />
              );
          })}
        </div>
      )}
    </div>
  );
}, (before, after) => before.renderInlineEventDetails === after.renderInlineEventDetails && sameWork(before.block, after.block));

/** The grouping makes its blocks anew each time; their steps stay the same. */
function sameWork(a: TurnWork, b: TurnWork): boolean {
  return a.id === b.id && a.state === b.state && a.endTs === b.endTs && a.startTs === b.startTs && a.actions === b.actions
    && a.items.length === b.items.length && a.items.every((item, index) => item === b.items[index]);
}

/** A non-event node interleaved into the transcript by timestamp — e.g. the
 *  host app's manual subtask-created cards, which must read in-line at the
 *  point in the conversation where the user acted, not all at the bottom. */
export interface TranscriptExtra {
  id: string;
  /** Render immediately after the last transcript item whose `ts` ≤ this. */
  afterTs: number;
  /** A message of one of the two sides (it may go on from the one above, and
   *  the one below from it). Absent: a line between the messages. */
  author?: RowAuthor;
  node: ReactNode | ((place: MessagePlace) => ReactNode);
}

/** Minimal history-error shape the transcript states understand. The host
 *  app's richer error type is structurally assignable. */
export interface TranscriptHistoryErrorState {
  /** HTTP status when known — 401 renders the unauthorized copy. */
  status: number | null;
  /** Which load failed; 'older' keeps the scroll anchor and uses the
   *  older-page copy. */
  operation: string;
}

export function Transcript({
  items, pending, onApprove, hiddenApprovalId, extras, hydrated = true,
  hasOlder = false, loadingOlder = false, onLoadOlder, historyError, onRetryHistory,
  renderItem = renderChatItem,
  workingIndicator,
  authors = null,
  renderActs,
  onRowMenu,
  renderTranslation,
  renderVia,
  renderOverlay,
  renderInlineEventDetails,
  scheduleFocus = null,
  onConsumeScheduleFocus,
  messageFocus = null,
  onConsumeMessageFocus,
  findActive = false,
  newFrom = null,
  scrollerSelector = '.main-scroll',
}: {
  items: TranscriptItem[];
  pending: boolean;
  onApprove: OnApprove;
  /** Approval id pinned elsewhere (e.g. a question dock). Suppress its
   *  inline transcript card so a pending question isn't shown twice. */
  hiddenApprovalId?: string;
  /** Extra nodes interleaved among the items by timestamp. */
  extras?: TranscriptExtra[];
  /** False while the session's history is still being fetched. The empty
   *  state is gated on this so switching to an unhydrated session doesn't
   *  flash "no messages" before the history arrives. */
  hydrated?: boolean;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  historyError?: TranscriptHistoryErrorState | null;
  onRetryHistory?: () => void;
  /** Item renderer override — the host app's adapter that injects its
   *  send/approval tracking around `renderChatItem`. */
  renderItem?: (item: TranscriptItem, ctx: RenderItemContext) => ReactNode;
  /** Activity indicator rendered while a turn is pending (except when the
   *  last item is an approval card — then we're waiting on the *user*). It
   *  stands where the actions of the answer will be. */
  workingIndicator?: ReactNode;
  /** Who writes, and whether the page is a dialogue (authors.tsx). Keep its
   *  identity: every row reads it. */
  authors?: TranscriptAuthors | null;
  /** What can be done with a message: over the row under the pointer, and
   *  always there under the last answer. */
  renderActs?: RenderRowActs;
  /** A right-click in a message's row. */
  onRowMenu?: (event: MouseEvent<HTMLElement>, target: RowTarget, row: HTMLElement) => void;
  /** A message's translation for the reader; null for none. */
  renderTranslation?: (item: MsgItem, answer: boolean) => ReactNode;
  /** Where a message of the owner's came from, over its name; null: nothing
   *  to say, and it may go on from the message above. */
  renderVia?: (item: MsgItem) => ReactNode;
  /** Overlay rendered inside the transcript root (e.g. selection actions). */
  renderOverlay?: (rootRef: RefObject<HTMLDivElement | null>) => ReactNode;
  /** Inline event-detail renderer for an owner that cannot open another panel. */
  renderInlineEventDetails?: (item: TranscriptItem) => ReactNode;
  /** Scroll request for the canonical message carrying a Schedule Run id. */
  scheduleFocus?: { runId: string } | null;
  onConsumeScheduleFocus?: () => void;
  /** Scroll+flash request for one exact transcript location (search / find /
   *  Inbox navigation, 0.6.7): a message identity, an interaction card
   *  anchor, or a turn number. The web layer loads the bounded context
   *  window first; while the target is absent this effect waits — the web
   *  layer consumes the focus itself on failure. */
  messageFocus?: {
    messageId?: string;
    interactionId?: string;
    turn?: number;
    nonce: number;
  } | null;
  onConsumeMessageFocus?: () => void;
  /** True while conversation find owns the scroll position: a new user
   *  message or streaming delta must not re-pin the view to the bottom. */
  findActive?: boolean;
  /** The turn whose answer the reader has not seen: a line with this word
   *  stands over it. */
  newFrom?: { turn: number; label: string } | null;
  /** Selector of the scrolling ancestor (a host app may wrap the transcript
   *  in its own scroll container, e.g. the Side Chat dock's
   *  `.sidechat-scroll`). Falls back to the transcript element itself. */
  scrollerSelector?: string;
}) {
  const t = useChatUiT();
  const ref = useRef<HTMLDivElement>(null);
  const dialogue = authors?.dialogue === true;

  // Track the trailing assistant bubble's text length too — providers stream
  // deltas into the last bubble, so items.length alone misses growth.
  const tailLen = items.length > 0 && 'text' in items[items.length - 1]!
    ? (items[items.length - 1] as { text: string }).text.length
    : 0;
  // Scroll-follow: pin to the bottom on items change, but ONLY while the user
  // is already at the bottom — scrolling up releases the pin so streaming
  // output doesn't yank the view back down. Scrolling back to the bottom (or
  // clicking the nav row's scroll-to-bottom button) re-engages it. Sending a
  // message or switching sessions also re-pins.
  const atBottomRef = useRef(true);
  const olderAnchorRef = useRef<{ scroller: HTMLElement; height: number; top: number } | null>(null);
  const lastScrollTopRef = useRef(0);

  function rememberOlderAnchor() {
    const el = ref.current;
    if (!el) return;
    const scroller = (el.closest(scrollerSelector) as HTMLElement | null) ?? el;
    olderAnchorRef.current = {
      scroller,
      height: scroller.scrollHeight,
      top: scroller.scrollTop,
    };
    atBottomRef.current = false;
  }

  function loadOlder() {
    if (!onLoadOlder || loadingOlder) return;
    rememberOlderAnchor();
    onLoadOlder();
  }

  function retryHistory() {
    if (!onRetryHistory) return;
    if (historyError?.operation === 'older') rememberOlderAnchor();
    onRetryHistory();
  }

  useEffect(() => {
    if (!loadingOlder) olderAnchorRef.current = null;
  }, [loadingOlder]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const scroller = (el.closest(scrollerSelector) as HTMLElement | null) ?? el;
    const onScroll = () => {
      const movingUp = scroller.scrollTop < lastScrollTopRef.current;
      lastScrollTopRef.current = scroller.scrollTop;
      atBottomRef.current =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_BOTTOM_PX;
      if (movingUp && scroller.scrollTop <= LOAD_OLDER_TOP_PX && hasOlder && !loadingOlder) {
        loadOlder();
      }
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    lastScrollTopRef.current = scroller.scrollTop;
    atBottomRef.current =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_BOTTOM_PX;
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [hasOlder, loadingOlder, onLoadOlder, scrollerSelector]);

  // The actual scroll container may be an ancestor (`.main-scroll` by
  // default, `scrollerSelector` otherwise), not our local `.transcript`
  // element, so we walk up via closest(). Jam scrollTop
  // twice — synchronously and on next rAF — to absorb async layout shifts from
  // markdown/highlight that grow the transcript after the initial measurement.
  const firstId = items[0] ? transcriptItemIdentity(items[0]) : undefined;
  // Most recent user message — a new one means the user just sent/steered, so
  // the view re-pins to the bottom even if they had scrolled up.
  let lastUserId: string | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user') { lastUserId = transcriptItemIdentity(it); break; }
  }
  const idsRef = useRef<{ firstId?: string; lastUserId?: string }>({});
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const previousIds = idsRef.current;
    const olderAnchor = olderAnchorRef.current;
    if (olderAnchor && previousIds.firstId !== firstId) {
      const restoreAnchor = () => {
        olderAnchor.scroller.scrollTop = olderAnchor.top
          + (olderAnchor.scroller.scrollHeight - olderAnchor.height);
      };
      restoreAnchor();
      const id = window.requestAnimationFrame(restoreAnchor);
      olderAnchorRef.current = null;
      atBottomRef.current = false;
      idsRef.current = { firstId, lastUserId };
      return () => window.cancelAnimationFrame(id);
    }
    // A new session (first item changed) or a freshly sent user message
    // re-pins to the bottom regardless of where the user had scrolled —
    // except while conversation find owns the scroll position.
    if (previousIds.firstId !== firstId || previousIds.lastUserId !== lastUserId) {
      if (!findActive) atBottomRef.current = true;
    }
    idsRef.current = { firstId, lastUserId };
    if (!atBottomRef.current) return;
    const scroller = (el.closest(scrollerSelector) as HTMLElement | null) ?? el;
    scroller.scrollTop = scroller.scrollHeight;
    const id = window.requestAnimationFrame(() => {
      scroller.scrollTop = scroller.scrollHeight;
    });
    return () => window.cancelAnimationFrame(id);
  }, [items.length, tailLen, pending, extras?.length, extras?.at(-1)?.id, firstId, lastUserId, findActive, scrollerSelector]);

  useEffect(() => {
    if (!scheduleFocus) return;
    const el = ref.current;
    if (!el) return;
    const target = [...el.querySelectorAll('[data-schedule-run]')]
      .find(node => node.getAttribute('data-schedule-run') === scheduleFocus.runId);
    if (target) {
      atBottomRef.current = false;
      target.scrollIntoView({ block: 'center' });
      onConsumeScheduleFocus?.();
      return;
    }
    if (hasOlder && !loadingOlder && onLoadOlder) {
      loadOlder();
      return;
    }
    if (!hasOlder && hydrated) onConsumeScheduleFocus?.();
    // loadOlder is intentionally driven by the current paging state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleFocus, items, hasOlder, loadingOlder, hydrated]);

  // Exact message/interaction navigation (0.6.7 search/find/Inbox): the web
  // layer has already ensured the bounded window containing the target is
  // loaded (or will arrive via `items`); while absent, wait — the web layer
  // consumes the focus itself on a failed context load.
  useEffect(() => {
    if (!messageFocus) return;
    const el = ref.current;
    if (!el) return;
    const target = messageFocus.messageId
      ? el.querySelector(`[data-transcript-source-id="${CSS.escape(messageFocus.messageId)}"]`)
      : messageFocus.interactionId
        ? el.querySelector(`[data-transcript-interaction-id="${CSS.escape(messageFocus.interactionId)}"]`)
        : messageFocus.turn !== undefined
          ? el.querySelector(`[data-transcript-turn="${messageFocus.turn}"]`)
          : null;
    if (!target) return;
    atBottomRef.current = false;
    target.scrollIntoView({ block: 'center' });
    const row = target.closest('.cv-msg') ?? target;
    row.classList.add('find-target-flash');
    window.setTimeout(() => row.classList.remove('find-target-flash'), 1600);
    onConsumeMessageFocus?.();
    // `items` re-fires the effect after the context window folds in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageFocus, items]);

  // Show the working indicator whenever a turn is pending, except when the
  // last item is a pending approval card — we're waiting on the *user*,
  // not the model, so an activity indicator would be misleading.
  const lastItem = items[items.length - 1];
  const showWorking = pending && !(lastItem?.kind === 'approval' && lastItem.status === 'pending')
    && workingIndicator != null;

  // Drop the approval card pinned elsewhere so it doesn't render twice. Only
  // the *pending* card is pinned; once resolved it shows inline as normal.
  const visibleItems = withTurnEnds(hiddenApprovalId
    ? items.filter(it => !(it.kind === 'approval' && it.approvalId === hiddenApprovalId))
    : items, pending);
  const endByTurn = new Map<number, StatusItem>();
  for (const item of visibleItems) {
    if (item.kind === 'turn-end') endByTurn.set(item.turn, item);
  }
  // `assistant` has no guessed process/result flag. The authoritative Terminal
  // Turn boundary supplies it: only the last non-empty assistant message of a
  // successfully worked turn is its answer.
  const resultByTurn = terminalResultByTurn(visibleItems, endByTurn);
  const vias = new Map<string, ReactNode>();
  if (renderVia) {
    for (const item of visibleItems) if (item.kind === 'user') vias.set(transcriptItemIdentity(item), renderVia(item));
  }
  const rows = transcriptRows(groupIntoBlocks(visibleItems, pending), extras, block =>
    block.kind === 'user' && (block.scheduledTask !== undefined || Boolean(vias.get(transcriptItemIdentity(block)))), newFrom?.turn ?? null);
  const targetOfRow = (row: TranscriptRow | undefined): RowTarget | null => {
    const block = row?.block;
    if (!block || (block.kind !== 'user' && block.kind !== 'assistant' && block.kind !== 'turn-work')) return null;
    const item = block.kind === 'turn-work' ? null : block;
    // The line of the steps speaks for a turn that said nothing.
    if (!item && rows.some(other => other.block?.kind === 'assistant' && other.block.turn === block.turn)) return null;
    return { id: row.key, item, at: block.ts, turn: block.turn, turnEnd: endByTurn.get(block.turn), answer: resultByTurn.get(block.turn) === row.key };
  };
  const targetOf = (id: string) => targetOfRow(rows.find(row => row.key === id));
  // Under the last answer: its actions, always there. While a turn runs the
  // sign of work has their place, so the end of the turn moves nothing. A turn
  // that ended without a word has them too: it can be forked.
  const last = rows[rows.length - 1];
  const lastBlock = last?.block;
  const lastSaid = last?.author === 'agent' && lastBlock
    ? [...rows].reverse().find(row => row.block?.kind === 'assistant' && row.block.turn === lastBlock.turn) : undefined;
  const [footLine, setFootLine] = useState<HTMLDivElement | null>(null);
  const footTarget: RowTarget | null = pending || !renderActs || !lastBlock || (last.author !== 'agent' && !endByTurn.has(lastBlock.turn)) ? null
    : targetOfRow(lastSaid) ?? { id: last.key, item: null, at: lastBlock.ts, turn: lastBlock.turn, turnEnd: endByTurn.get(lastBlock.turn), answer: false };
  const footActs = footTarget && renderActs!(footTarget, 'foot');
  const nodeOf = (row: TranscriptRow): ReactNode => {
    const { block, extra, at, continued } = row;
    if (extra) return <Fragment key={row.key}>{typeof extra.node === 'function' ? extra.node({ continued }) : extra.node}</Fragment>;
    if (!block) return null;
    if (block.kind === 'turn-work') {
      return (
        <AuthorRow key={row.key} author="agent" rowId={row.key} className="cv-work" at={at} continued={continued}>
          <TurnWorkBlock block={block} renderInlineEventDetails={renderInlineEventDetails} />
        </AuthorRow>
      );
    }
    const words = block.kind === 'user' || block.kind === 'assistant';
    const body = renderItem(block, {
      onApprove,
      continued,
      ...(words ? {
        via: vias.get(row.key) ?? undefined,
        translation: renderTranslation?.(block, resultByTurn.get(block.turn) === row.key) ?? undefined,
      } : {}),
    });
    return words || row.author === null ? body
      : <AuthorRow key={row.key} author={row.author} at={at} continued={continued}>{body}</AuthorRow>;
  };
  const list = (
    <>
      {dayBoxes(rows.flatMap(row => [
        ...(row.day !== null ? [{ day: row.day, node: <DayLine key={`day:${new Date(row.day).toDateString()}`} at={row.day} /> }] : []),
        ...(row.isNew ? [{ day: null, node: <NewLine key="new" label={newFrom!.label} /> }] : []),
        { day: null, node: nodeOf(row) },
      ]))}
      {(pending || footTarget) && (
        <div className="cv-foot" ref={setFootLine} data-testid={pending ? 'turn-foot' : 'answer-acts'}>
          {pending ? showWorking && workingIndicator : footActs}
          {!pending && footActs && dialogue && <ActsTime at={footTarget!.at} />}
        </div>
      )}
    </>
  );

  return (
    <div className="transcript" ref={ref} data-faces={dialogue ? undefined : 'none'} onContextMenu={onRowMenu && (event => {
      const row = rowOf(event.target as Element);
      const target = row && targetOf(row.dataset.rowId!);
      if (target) onRowMenu(event, target, row);
    })}>
      <ScrollerSelectorContext.Provider value={scrollerSelector}>
      <TranscriptAuthorsContext.Provider value={authors}>
      <RowActsContext.Provider value={renderActs !== undefined}>
        {historyError && (
          <div className="transcript-history-error" role="alert">
            <span>
              {historyError.status === 401
                ? t('transcript.history.unauthorized')
                : historyError.operation === 'older'
                  ? t('transcript.history.olderError')
                  : t('transcript.history.error')}
            </span>
            {onRetryHistory && (
              <button className={buttonClass('secondary', 'sm')} type="button" onClick={retryHistory}>
                {t('transcript.history.retry')}
              </button>
            )}
          </div>
        )}
        {hasOlder && onLoadOlder && !historyError && (
          <div className="transcript-history-load">
            <button className={buttonClass('ghost', 'sm')} type="button" onClick={loadOlder} disabled={loadingOlder}>
              {loadingOlder ? t('transcript.history.loading') : t('transcript.history.older')}
            </button>
          </div>
        )}
        {items.length === 0 && (extras?.length ?? 0) === 0 && !pending && hydrated && (
          <div className="transcript-empty">{t('transcript.empty')}</div>
        )}
        {list}
        {renderActs && <RowActs rootRef={ref} foot={footTarget && footLine ? { id: footTarget.id, line: footLine } : null} targetOf={targetOf} render={renderActs} dialogue={dialogue} />}
        {renderOverlay?.(ref)}
      </RowActsContext.Provider>
      </TranscriptAuthorsContext.Provider>
      </ScrollerSelectorContext.Provider>
    </div>
  );
}
