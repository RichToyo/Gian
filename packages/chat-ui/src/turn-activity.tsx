import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { displayToolName } from './tool-names.js';
import { useChatUiT, type ChatUiTranslate } from './i18n.js';
import type { DiffItem, ReasoningItem, TranscriptItem } from './types.js';
import { formatElapsed } from './utils.js';
import { Caret, MarkdownText, useStableExpand } from './items.js';
import { ApprovalLine } from './approval-cards.js';
import { eventDetailText, EventLine } from './event-lines.js';
import { transcriptItemIdentity } from './identity.js';

/**
 * A turn's work, shown the way the Codex app shows it: each stretch of
 * thinking is one muted line ("Thinking", then "Thought for 8s") and each
 * stretch of tool work is one summary line ("Read files, ran commands and
 * edited files"). Both expand in place, inside the chat; nothing opens in a
 * side panel.
 */
export type TurnWorkSegment =
  | { kind: 'thinking'; id: string; items: ReasoningItem[]; startTs: number; endTs?: number }
  | { kind: 'activity'; id: string; items: TranscriptItem[]; startTs: number; endTs?: number };

/** Splits a turn's work items into alternating thinking and activity
 *  stretches, in order. A stretch ends where the next one starts; the last
 *  one ends with the turn (`turnEndTs`), or is still running without it. */
export function segmentTurnWork(items: TranscriptItem[], turnEndTs?: number): TurnWorkSegment[] {
  const segments: TurnWorkSegment[] = [];
  for (const item of items) {
    const kind = item.kind === 'reasoning' ? 'thinking' : 'activity';
    const last = segments[segments.length - 1];
    if (last && last.kind === kind) {
      (last.items as TranscriptItem[]).push(item);
      continue;
    }
    if (last) last.endTs = item.ts;
    const id = `${kind}_${transcriptItemIdentity(item)}`;
    segments.push(kind === 'thinking'
      ? { kind, id, items: [item as ReasoningItem], startTs: item.ts }
      : { kind, id, items: [item], startTs: item.ts });
  }
  const last = segments[segments.length - 1];
  if (last && turnEndTs !== undefined) last.endTs = Math.max(turnEndTs, last.startTs);
  return segments;
}

type ActivityGroup =
  | 'read' | 'search' | 'command' | 'edit' | 'web' | 'tool' | 'agent' | 'request' | 'compact' | 'notice';

function activityGroup(item: TranscriptItem): ActivityGroup | null {
  switch (item.kind) {
    case 'file-read': return 'read';
    case 'file-search': return 'search';
    case 'command': return 'command';
    case 'diff': return 'edit';
    case 'web-search': return 'web';
    case 'tool': return 'tool';
    case 'agent-spawn': return 'agent';
    case 'approval': return 'request';
    case 'compaction': return 'compact';
    case 'auto-notice': return 'notice';
    default: return null;
  }
}

/** "Read files, ran commands and edited a file": one phrase per kind of work
 *  in the order it first happened, singular or plural by count. */
export function activitySummary(items: TranscriptItem[], t: ChatUiTranslate): string {
  const counts = new Map<ActivityGroup, number>();
  for (const item of items) {
    const group = activityGroup(item);
    if (!group) continue;
    const amount = item.kind === 'diff' ? Math.max(1, (item as DiffItem).files.length) : 1;
    counts.set(group, (counts.get(group) ?? 0) + amount);
  }
  const phrases = Array.from(counts, ([group, count]) =>
    t(`transcript.activity.${group}.${count === 1 ? 'one' : 'many'}`));
  if (phrases.length === 0) return t('transcript.activity.generic');
  const sentence = phrases.length === 1
    ? phrases[0]!
    : `${phrases.slice(0, -1).join(', ')} ${t('transcript.activity.and')} ${phrases[phrases.length - 1]!}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** What the Agent is doing right now, for the line of a stretch still
 *  running. Only steps that are actually in progress get one; reads, searches
 *  and edits arrive already done, so the stretch keeps its summary. */
export function activeActivityLabel(item: TranscriptItem, t: ChatUiTranslate): string | null {
  const fill = (key: Parameters<ChatUiTranslate>[0], value: string) =>
    t(key).replace('{target}', value.split('\n', 1)[0]!.trim());
  switch (item.kind) {
    case 'command':
      return item.status === 'running' ? fill('transcript.activity.live.command', item.command) : null;
    case 'tool':
      return item.status === 'running' || item.status === 'pending'
        ? fill('transcript.activity.live.tool', displayToolName(item.name))
        : null;
    case 'agent-spawn':
      return item.status === 'running' ? fill('transcript.activity.live.agent', item.description) : null;
    default:
      return null;
  }
}

/** The newest line of a trace that is still being written, as plain words. */
export function latestThought(items: readonly ReasoningItem[]): string {
  const lines = (items[items.length - 1]?.text ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? '').replace(/^[#>*\-\s]+|\*\*/g, '');
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** One stretch of thinking. Live: "Thinking" with a shimmer and the latest
 *  line of the trace beside it. Done: "Thought for 8s". Expands in place to
 *  the trace in a short, fading, scrollable body. */
export function ThinkingLine({
  segment,
  live,
  defaultOpen = false,
}: {
  segment: Extract<TurnWorkSegment, { kind: 'thinking' }>;
  live: boolean;
  /** Mount already expanded (a finished turn's only step). */
  defaultOpen?: boolean;
}) {
  const t = useChatUiT();
  const { open, toggle } = useStableExpand(defaultOpen);
  const now = useNow(live);
  const text = segment.items.map(item => item.text.trim()).filter(Boolean).join('\n\n');
  const expandable = text.length > 0;
  const preview = live ? latestThought(segment.items) : '';
  const elapsed = formatElapsed(Math.max(0, (segment.endTs ?? now) - segment.startTs));
  const bodyRef = useRef<HTMLDivElement>(null);
  // While the trace is still being written, keep its newest line in view.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (el && live) el.scrollTop = el.scrollHeight;
  }, [live, open, text]);
  return (
    <div className={`think${open ? ' open' : ''}${live ? ' is-live' : ''}`} data-testid="thinking-line">
      <button
        type="button"
        className="think-head"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={expandable ? toggle : undefined}
      >
        <span className={`think-label${live ? ' shimmer' : ''}`}>
          {live ? t('transcript.thinking.live') : t('transcript.thinking.done').replace('{time}', elapsed)}
        </span>
        {live && preview && <span className="think-preview">{preview}</span>}
        {expandable && <Caret className="think-caret" />}
      </button>
      {open && expandable && (
        <div className="think-body" data-testid="thinking-body">
          <div className="think-scroll" ref={bodyRef}>
            <MarkdownText>{text}</MarkdownText>
          </div>
        </div>
      )}
    </div>
  );
}

/** Long details keep a capped, scrolling form. */
const ROW_DETAIL_SCROLL_LINES = 16;

/** One work item as a row that expands in place to its detail: the
 *  structured payload when one exists, colored hunks for a diff. Resolved
 *  requests stay static — they already are the full record. */
export function EventRow({
  item,
  autoOpen = false,
  autoOpenRequest,
  rowRef,
  turnCompleted = false,
}: {
  item: TranscriptItem;
  autoOpen?: boolean;
  autoOpenRequest?: object | string;
  rowRef?: (el: HTMLElement | null) => void;
  turnCompleted?: boolean;
}) {
  const { open, setOpen, toggle } = useStableExpand(autoOpen);
  const wasAutoOpenRef = useRef(autoOpen);
  useLayoutEffect(() => {
    if (autoOpen) setOpen(true);
    else if (wasAutoOpenRef.current) setOpen(false);
    wasAutoOpenRef.current = autoOpen;
  }, [autoOpen, autoOpenRequest, setOpen]);
  if (item.kind === 'approval') return <ApprovalLine item={item} />;
  const text = eventDetailText(item);
  if (!text) return <EventLine item={item} rowRef={rowRef} turnCompleted={turnCompleted} />;
  const scroll = text.split('\n').length > ROW_DETAIL_SCROLL_LINES;
  // Colored hunks only when hunks actually exist; a hunk-less diff (stats
  // only) falls back to the text form so the expansion is never empty.
  const hasHunks = item.kind === 'diff' && item.files.some(file => file.hunks.length > 0);
  return (
    <>
      <EventLine item={item} expand={{ open, toggle }} rowRef={rowRef} turnCompleted={turnCompleted} />
      {open && (
        hasHunks && item.kind === 'diff'
          ? <DiffDetail item={item} />
          : (
            <div className={`trow-detail${scroll ? ' scroll' : ''}`}>
              <pre className="tool-output">{text}</pre>
            </div>
          )
      )}
    </>
  );
}

/** Same colored hunk rendering as the transcript's inline mini-diff, per file. */
function DiffDetail({ item }: { item: DiffItem }) {
  return (
    <div className="trow-detail diff">
      {item.files.map((file, fileIndex) => (
        <Fragment key={fileIndex}>
          {item.files.length > 1 && (
            <div className="dline ctx">
              <span className="dsign"> </span>
              <span className="dtext">{file.path}  +{file.add} −{file.del}</span>
            </div>
          )}
          {file.hunks.map((hunk, hunkIndex) => (
            <Fragment key={hunkIndex}>
              <div className="dline hunk">{hunk.header}</div>
              {hunk.lines.map((line, lineIndex) => (
                <div key={lineIndex} className={`dline ${line.kind}`}>
                  <span className="dsign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</span>
                  <span className="dtext">{line.text}</span>
                </div>
              ))}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </div>
  );
}

/** One stretch of tool work as a single summary line that expands in place
 *  to its rows; each row expands to its own detail. While the stretch is
 *  still running the line names what is happening now. */
export function ActivityFold({
  segment,
  live,
  turnLive,
  renderRow,
  defaultOpen = false,
}: {
  /** Mount already expanded (a finished turn's only step). */
  defaultOpen?: boolean;
  segment: Extract<TurnWorkSegment, { kind: 'activity' }>;
  /** This stretch is the one still running. */
  live: boolean;
  /** The turn is still running (rows keep their live timers). */
  turnLive: boolean;
  renderRow?: (item: TranscriptItem) => ReactNode;
}) {
  const t = useChatUiT();
  const { open, toggle } = useStableExpand(defaultOpen);
  const newest = segment.items[segment.items.length - 1]!;
  const label = (live ? activeActivityLabel(newest, t) : null) ?? activitySummary(segment.items, t);
  return (
    <div className={`activity${open ? ' open' : ''}${live ? ' is-live' : ''}`} data-testid="activity-fold">
      <button type="button" className="activity-head" aria-expanded={open} onClick={toggle}>
        <span className={`activity-label${live ? ' shimmer' : ''}`}>{label}</span>
        <Caret className="activity-caret" />
      </button>
      {open && (
        <div className="activity-rows" data-testid="activity-rows">
          {segment.items.map(item => {
            const rowId = transcriptItemIdentity(item);
            // A running command keeps its streaming output under its row.
            const streaming = turnLive
              && item.kind === 'command'
              && item.status === 'running'
              && item.stdout.length > 0;
            return (
              <Fragment key={rowId}>
                {streaming
                  ? <EventLine item={item} />
                  : renderRow ? renderRow(item) : <EventRow item={item} turnCompleted={!turnLive} />}
                {streaming && (
                  <div className="trow-detail cmd turn-work-live-stream">
                    <div className="cmd-stream">
                      <span>{item.stdout}</span>
                      <span className="cmd-cursor" />
                    </div>
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
