import type { MsgItem, StatusItem, TranscriptItem } from '../types.js';
import { proxyLogoSource } from '../components/AgentLogo.js';
import { displayToolNamesIn } from '@gian/chat-ui';

/** Every message the assistant engine delivers into an assistant's chat
 *  starts with its standing instruction block. */
export const ASSISTANT_DELIVERY_PREFIX = '[Gian PA] ';
const OWNER_MARKER = '\n\nOwner: ';
const EVENT_HEADER = /\n\n\[Gian event \/ ([^/\]\n]+) \/ ([^/\]\n]+) \/ [^\]\n]+\]\n([\s\S]*)$/;

type Payload = Record<string, unknown>;

/** A Worker chat as the directory knows it. A bare string is its title. */
export interface WorkerInfo { name?: string; proxy?: string | null }
export type WorkerLookup = (sessionId: string) => string | WorkerInfo | undefined;

function workerInfo(lookup: WorkerLookup, sessionId: string): WorkerInfo {
  const found = sessionId ? lookup(sessionId) : undefined;
  return typeof found === 'string' ? { name: found } : (found ?? {});
}

/** Short scalar facts of a connector's data: "101 · main · failed". */
function dataSummary(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  return Object.values(value as Payload)
    .filter(entry => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
    .slice(0, 4)
    .map(entry => String(entry).trim())
    .filter(Boolean)
    .join(' · ');
}

/** The tag before an event row: who or what it came from (never a bare
 *  "Event"). */
export function assistantEventTag(source: string, kind: string): string {
  if (kind === 'timer.due') return 'Follow-up';
  if (kind === 'job.accepted' || kind === 'work.created' || kind === 'work.opened') return 'Work';
  if (kind === 'memory.updated') return 'Memory';
  if (kind.startsWith('approval.') || kind === 'question.answered') return 'Approval';
  if (kind.startsWith('ask.')) return 'Needs you';
  if (kind === 'message' || source === 'user') return 'You';
  if (source === 'connector' || kind.startsWith('connector.')) return 'Connector';
  if (source === 'worker' || kind.startsWith('worker.')) return 'Worker';
  if (source === 'timer') return 'Follow-up';
  if (source === 'bot') return 'Bot';
  return 'Gian';
}

/** A machine kind in words: "check_suite.completed" → "check suite completed". */
export function kindWords(kind: string): string {
  return kind.split(/[._-]+/).filter(Boolean).join(' ').toLowerCase();
}

function sentence(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function firstLine(value: string, limit = 160): string {
  const line = value.split('\n').map(part => part.trim()).find(Boolean) ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** One line saying what an assistant event was: a Worker's report, a
 *  follow-up coming due, a connector delivery, work started or closed. Every
 *  kind reads as words; a raw kind ("work.opened") never shows. `workerName`
 *  resolves a Worker chat id to its title. */
export function describeAssistantEvent(
  source: string,
  kind: string,
  payload: Payload,
  workerName: WorkerLookup = () => undefined,
): string {
  const worker = text(payload.workerTitle) || workerInfo(workerName, text(payload.sessionId)).name || 'Worker';
  const detail = displayToolNamesIn(firstLine(
    text(payload.summary) || text(payload.text) || text(payload.description) || text(payload.note),
  ));
  const withDetail = (head: string) => (detail ? `${head}: ${detail}` : head);
  const title = firstLine(text(payload.title));
  switch (kind) {
    case 'message': return `You wrote: ${firstLine(text(payload.text))}`;
    case 'worker.completed':
      return payload.awaitingReply === true
        ? `${worker} finished and waits for a reply${detail ? `: ${detail}` : ''}`
        : withDetail(`${worker} finished`);
    case 'worker.stalled': {
      const minutes = typeof payload.minutes === 'number' ? payload.minutes : null;
      return `${worker} shows no output${minutes ? ` for ${minutes} min` : ''}`;
    }
    case 'worker.resumed': return `${worker} is working again`;
    case 'worker.failed': return withDetail(`${worker} failed`);
    case 'worker.stopped': return withDetail(`${worker} stopped`);
    case 'worker.unknown': return withDetail(`${worker} ended without a clear result`);
    case 'worker.needs_user': return withDetail(`${worker} needs you`);
    case 'worker.progress': return withDetail(`${worker} reported progress`);
    case 'worker.approval': {
      const what = displayToolNamesIn(firstLine(text(payload.subject) || text(payload.description) || text(payload.title)));
      return `${worker} asks for approval${what ? `: ${what}` : ''}`;
    }
    case 'worker.question': {
      const what = firstLine(text(payload.description) || text(payload.subject) || text(payload.title));
      return `${worker} asks${what ? `: ${what}` : ' a question'}`;
    }
    case 'work.created':
    case 'work.opened':
      return title ? `Started work: ${title}` : 'Started work';
    case 'job.accepted': {
      const summary = firstLine(text(payload.summary));
      return title ? `Closed work: ${title}${summary ? ` · ${summary}` : ''}` : summary ? `Closed work: ${summary}` : 'Closed work';
    }
    case 'timer.due': return withDetail('Follow-up due');
    case 'approval.granted':
    case 'approval.denied':
    case 'question.answered': {
      const what = displayToolNamesIn(firstLine(text(payload.title) || text(payload.description) || text(payload.toolName)));
      const verb = kind === 'approval.granted' ? 'Allowed' : kind === 'approval.denied' ? 'Denied' : 'Answered';
      return `${verb} ${worker}${what ? `: ${what}` : ''}`;
    }
    case 'memory.updated': {
      const files = Array.isArray(payload.files)
        ? (payload.files as unknown[]).map(file => (file && typeof file === 'object' ? text((file as Payload).path) : '')).filter(Boolean)
        : [];
      return files.length ? `Updated memory: ${files.join(', ')}` : 'Updated memory';
    }
    case 'ask.opened': return `Asked you: ${firstLine(text(payload.question))}`;
    case 'ask.closed': return `Question closed${text(payload.reason) ? `: ${firstLine(text(payload.reason))}` : ''}`;
    case 'ask.answered': return `You answered: ${firstLine(text(payload.answer))}`;
    default: {
      if (source === 'connector' || kind.startsWith('connector.')) {
        const facts = dataSummary(payload.data);
        return `${text(payload.name) || 'Connector'}: ${kindWords(kind.replace(/^connector\./, ''))}${facts ? ` · ${facts}` : ''}`;
      }
      if (source === 'worker' || kind.startsWith('worker.')) return withDetail(`${worker} ${kindWords(kind.replace(/^worker\./, ''))}`);
      return withDetail(sentence(kindWords(kind)));
    }
  }
}

/**
 * Shows an assistant's chat the way the owner thinks of it. Each delivered
 * message carries the engine's instruction block: an owner message becomes
 * just what the owner typed, and an event (a Worker report, a follow-up, a
 * connector delivery) becomes one status line. Other chats pass through.
 */
export function presentAssistantItems(
  items: TranscriptItem[],
  workerName: WorkerLookup = () => undefined,
): TranscriptItem[] {
  if (!items.some(item => item.kind === 'user' && item.text.startsWith(ASSISTANT_DELIVERY_PREFIX))) {
    return items;
  }
  return items.map(item => {
    if (item.kind !== 'user' || !item.text.startsWith(ASSISTANT_DELIVERY_PREFIX)) return item;
    const owner = item.text.indexOf(OWNER_MARKER);
    if (owner >= 0) {
      const { composerDocument: _document, contextItems: _context, ...rest } = item as MsgItem & {
        composerDocument?: unknown;
        contextItems?: unknown;
      };
      return { ...rest, text: item.text.slice(owner + OWNER_MARKER.length) } as MsgItem;
    }
    const event = EVENT_HEADER.exec(item.text);
    let payload: Payload = {};
    if (event) {
      try {
        const parsed = JSON.parse(event[3]!) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Payload;
      } catch {
        // A trimmed payload is no longer JSON; the line still names the event.
      }
    }
    const source = event ? event[1]!.trim() : '';
    const kind = event ? event[2]!.trim() : '';
    const worker = workerInfo(workerName, text(payload.sessionId));
    const tag = event ? assistantEventTag(source, kind) : undefined;
    const status: StatusItem = {
      kind: 'status',
      id: item.id,
      text: event
        ? describeAssistantEvent(source, kind, payload, workerName)
        : 'Assistant update',
      ts: item.ts,
      turn: item.turn,
      ...(tag ? { tag } : {}),
      ...(tag === 'Worker' && worker.proxy ? { icon: proxyLogoSource(worker.proxy) } : {}),
      ...(tag === 'Worker' && text(payload.sessionId) ? { targetSessionId: text(payload.sessionId) } : {}),
    };
    return status;
  });
}

/** Every task an assistant sends a Worker starts with this supervision
 *  block (Host `pa/engine.ts`). */
export const WORKER_SPEC_PREFIX = '[Supervised Gian Worker] ';

/**
 * Shows a Worker's chat the way the mockup reads: the bot's task without the
 * Host's supervision boilerplate. The bot is the author of its row
 * (transcript/authors.tsx); one that is gone is named in the words.
 */
export function presentWorkerItems(items: TranscriptItem[], botKnown: boolean): TranscriptItem[] {
  if (!items.some(item => item.kind === 'user' && item.text.startsWith(WORKER_SPEC_PREFIX))) return items;
  return items.map(item => {
    if (item.kind !== 'user' || !item.text.startsWith(WORKER_SPEC_PREFIX)) return item;
    const split = item.text.indexOf('\n\n');
    const spec = (split >= 0 ? item.text.slice(split + 2) : item.text.slice(WORKER_SPEC_PREFIX.length)).trim();
    const { composerDocument: _document, contextItems: _context, ...rest } = item as MsgItem & {
      composerDocument?: unknown;
      contextItems?: unknown;
    };
    return { ...rest, text: botKnown ? spec : `[From your assistant] ${spec}` } as MsgItem;
  });
}


// ─── 0.7 bots: one conversation per bot ──────────────────────────────────────

/** Turns delivered by the first 0.7 Hosts began with the bot's standing
 *  instructions; later Hosts send those ahead of the turn instead. */
const BOT_PROMPT_PREFIX = '[Gian bot] ';
const BATCH_HEADER = /^\[Gian: \d+ items arrived\]\n\n/;
const PART_START = /\n\n(?=Owner(?: \(work item [^)]+\))?: |Owner opened work item |Owner answered your question |\[Gian event \/ |\[Gian, while you work\] )/;
/** An urgent Worker event steered into a running turn, as one line. */
const STEERED_PART = /^\[Gian, while you work\] ([\s\S]*)$/;
const OWNER_PART = /^Owner(?: \(work item [^)]+\))?: ([\s\S]*)$/;
/** After the event's id: its work item, and for a bot in a channel where its
 *  answer goes ("conversation_id: … root_id: …"), which is for the bot only. */
const EVENT_PART = /^\[Gian event \/ ([^/\]\n]+) \/ ([^/\]\n]+) \/ ([^\]\n]+)\](?: \(work item ([^)]+)\))?[^\n]*\n([\s\S]*)$/;
/** A Worker's event as the Go Host words it for the bot: `Worker "Fix the
 *  login" (session s-1, assignment a-1) completed.` and its report, or what it
 *  asks. */
const WORKER_EVENT = /^Worker "([^\n]*?)" \(session ([^,)\s]+)(?:, assignment [^)\n]*)?\) ([\s\S]*)$/;
const WORK_PART = /^Owner opened work item ([^:\s]+): ([^\n]*)/;

/** Bot events the conversation does not show as lines: a Worker's progress
 *  belongs in the bot's Activity, not in its chat. */
export const BOT_QUIET_EVENT_KINDS: ReadonlySet<string> = new Set(['worker.progress', 'worker.resumed']);
/** Bot events that start a task: a "Task started" card, not a line. */
export const BOT_TASK_START_KINDS: ReadonlySet<string> = new Set(['work.opened', 'work.created']);

/** A task the bot (or the owner) started, where the conversation shows it. */
export interface BotTaskStart {
  id: string;
  /** The work item; null when the delivery did not name it. */
  taskId: string | null;
  title: string;
  ts: number;
}
const ANSWER_PART = /^Owner answered your question (\S+) "([\s\S]*?)": ([\s\S]*?)(?:\nIt concerns Worker session[\s\S]*)?$/;

/** Whether an event tells of a question that stands in the conversation itself. */
export const askOf = (kind: string, payload: Payload, askIds: ReadonlySet<string> | undefined): boolean =>
  !!askIds && kind.startsWith('ask.') && askIds.has(text(payload.askId) || text(payload.ask_id));

/** True for a user item the Host delivered into a bot's conversation. */
function isBotDelivery(value: string): boolean {
  return value.startsWith(BOT_PROMPT_PREFIX) || BATCH_HEADER.test(value) || /^Owner(?: \(work item [^)]+\))?: /.test(value)
    || value.startsWith('Owner opened work item ') || value.startsWith('Owner answered your question ')
    || value.startsWith('[Gian event / ') || value.startsWith('[Gian, while you work] ');
}

function deliveryParts(value: string): string[] {
  let body = value;
  if (body.startsWith(BOT_PROMPT_PREFIX)) {
    const start = body.search(PART_START);
    body = start >= 0 ? body.slice(start + 2) : '';
  }
  body = body.replace(BATCH_HEADER, '');
  return body ? body.split(PART_START) : [];
}

/** What an event says: JSON from the TypeScript Host, words from the Go Host. */
function eventPayload(body: string): Payload {
  const worker = WORKER_EVENT.exec(body);
  if (worker) {
    const [, name, sessionId, said] = worker as unknown as [string, string, string, string];
    const [happened = '', report = ''] = said.split(/\nReport:\n([\s\S]*)/);
    const asked = /^asks(?: for approval)?: ([\s\S]*?)(?=\n(?:category|session_id): |$)/.exec(said);
    return {
      sessionId,
      // "Worker" is the Host's word for one without a name; the list may know it.
      ...(name !== 'Worker' ? { workerTitle: name } : {}),
      ...(asked ? { description: asked[1] } : { summary: report, awaitingReply: happened.includes('waits for a reply') }),
    };
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Payload : {};
  } catch {
    // A trimmed payload is no longer JSON; the line still names the event.
    return {};
  }
}

/** One status line for a bot event (from the transcript or the bot's record). */
export function botEventLine(
  id: string,
  source: string,
  kind: string,
  payload: Payload,
  at: { ts: number; turn: number },
  workerName: WorkerLookup = () => undefined,
): StatusItem {
  const tag = assistantEventTag(source, kind);
  const worker = workerInfo(workerName, text(payload.sessionId));
  return {
    kind: 'status',
    id,
    text: describeAssistantEvent(source, kind, payload, workerName),
    ts: at.ts,
    turn: at.turn,
    tag,
    ...(tag === 'Worker' && worker.proxy ? { icon: proxyLogoSource(worker.proxy) } : {}),
    ...((tag === 'Worker' || tag === 'Approval') && text(payload.sessionId) ? { targetSessionId: text(payload.sessionId) } : {}),
  };
}

/**
 * A bot's conversation the way the owner reads it (0.7 bots): a single owner
 * message arrives as typed; several items arrive as one batch ("[Gian: N
 * items arrived]"). An owner message becomes just what the owner typed; an
 * event (a Worker report, an approval the bot gave, a connector delivery, a
 * follow-up, an urgent Worker note steered into a running turn) becomes one
 * tagged line; a Worker's progress shows nowhere (it belongs in the
 * Activity), and a task the bot or the owner started becomes a task start
 * (shown as a card). A question to the owner stands as a message of its own
 * with its answer, so `askIds` get no line. Returns the event ids already
 * shown, so the bot's own record can add what the transcript does not carry.
 */
export function presentBotItems(
  items: TranscriptItem[],
  workerName: WorkerLookup = () => undefined,
  askIds?: ReadonlySet<string>,
): { items: TranscriptItem[]; shownEventIds: Set<string>; taskStarts: BotTaskStart[] } {
  const shownEventIds = new Set<string>();
  const taskStarts: BotTaskStart[] = [];
  const out: TranscriptItem[] = [];
  for (const item of items) {
    if (item.kind !== 'user' || !isBotDelivery(item.text)) {
      out.push(item);
      continue;
    }
    const parts = deliveryParts(item.text);
    let ownerShown = false;
    parts.forEach((part, index) => {
      const id = index === 0 ? item.id : `${item.id}#${index}`;
      const owner = OWNER_PART.exec(part);
      if (owner) {
        const { composerDocument: _document, contextItems: _context, attachments, ...rest } = item as MsgItem & {
          composerDocument?: unknown;
          contextItems?: unknown;
        };
        out.push({
          ...rest,
          id,
          text: owner[1]!.trim(),
          ...(!ownerShown && attachments ? { attachments } : {}),
        } as MsgItem);
        ownerShown = true;
        return;
      }
      const event = EVENT_PART.exec(part);
      if (event) {
        shownEventIds.add(event[3]!.trim());
        const kind = event[2]!.trim();
        if (BOT_QUIET_EVENT_KINDS.has(kind)) return;
        const payload = eventPayload(event[5]!);
        if (askOf(kind, payload, askIds)) return;
        if (BOT_TASK_START_KINDS.has(kind)) {
          taskStarts.push({ id, taskId: event[4]?.trim() || null, title: text(payload.title), ts: item.ts });
          return;
        }
        out.push(botEventLine(id, event[1]!.trim(), kind, payload, item, workerName));
        return;
      }
      const work = WORK_PART.exec(part);
      if (work) {
        taskStarts.push({ id, taskId: work[1]!.trim(), title: work[2]!.trim(), ts: item.ts });
        return;
      }
      const answer = ANSWER_PART.exec(part);
      if (answer) {
        if (askIds?.has(answer[1]!)) return;
        out.push(botEventLine(id, 'user', 'ask.answered', { question: answer[2], answer: answer[3] }, item, workerName));
        return;
      }
      const steered = STEERED_PART.exec(part);
      if (steered) {
        const session = /\(session ([^)\s]+)\)/.exec(steered[1]!)?.[1];
        out.push({
          kind: 'status',
          id,
          // Gian's instruction to the bot ("Decide with …") is not for the owner.
          text: firstLine(steered[1]!
            .replace(/ \(session [^)]+\)/, '')
            .replace(/ \(request [^)]*\)\.[\s\S]*$/, ''), 240),
          ts: item.ts,
          turn: item.turn,
          tag: 'Worker',
          ...(session ? { targetSessionId: session } : {}),
        });
        return;
      }
      out.push({ kind: 'status', id, text: firstLine(part), ts: item.ts, turn: item.turn });
    });
  }
  return { items: out, shownEventIds, taskStarts };
}
