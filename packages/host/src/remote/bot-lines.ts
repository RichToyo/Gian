import type { RemoteBotTag } from '@gian/remote-protocol';

/**
 * One line for a bot event, the words desktop shows in a bot's conversation
 * (packages/web/src/presentation/assistant-transcript.ts: assistantEventTag,
 * describeAssistantEvent). Remote clients get these from the Host so every
 * client reads the same; keep the two in step.
 */

type Payload = Record<string, unknown>;

/** Bot events a conversation does not show: a Worker's progress belongs in
 *  the bot's Activity. */
export const BOT_QUIET_EVENT_KINDS: ReadonlySet<string> = new Set(['worker.progress', 'worker.resumed']);
/** Bot events that start a task (a "Task started" card). */
export const BOT_TASK_START_KINDS: ReadonlySet<string> = new Set(['work.opened', 'work.created']);

/** Who or what an event came from. */
export function botEventTag(source: string, kind: string): RemoteBotTag {
  if (kind === 'timer.due') return 'follow_up';
  if (kind === 'job.accepted' || kind === 'work.created' || kind === 'work.opened') return 'work';
  if (kind === 'memory.updated') return 'memory';
  if (kind.startsWith('approval.') || kind === 'question.answered') return 'approval';
  if (kind.startsWith('ask.')) return 'needs_you';
  if (kind === 'message' || source === 'user') return 'you';
  if (source === 'connector' || kind.startsWith('connector.')) return 'connector';
  if (source === 'worker' || kind.startsWith('worker.')) return 'worker';
  if (source === 'timer') return 'follow_up';
  if (source === 'bot') return 'bot';
  return 'gian';
}

/** "mcp__gian__session_send" → "gian.session_send" (chat-ui displayToolNamesIn). */
function displayToolNamesIn(text: string): string {
  return text.replace(/\bmcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*?)__([A-Za-z0-9_.-]+)/g, '$1.$2');
}

function kindWords(kind: string): string {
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

function dataSummary(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  return Object.values(value as Payload)
    .filter(entry => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
    .slice(0, 4)
    .map(entry => String(entry).trim())
    .filter(Boolean)
    .join(' · ');
}

/** What an event was, in words. `workerName` resolves a Worker
 *  conversation id to its title. */
export function describeBotEvent(
  source: string,
  kind: string,
  payload: Payload,
  workerName: (sessionId: string) => string | undefined = () => undefined,
): string {
  const sessionId = text(payload.sessionId);
  const worker = text(payload.workerTitle) || (sessionId ? workerName(sessionId) : undefined) || 'Worker';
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

/** Gian's supervision boilerplate ahead of a task a bot sends a Worker
 *  (pa/engine.ts). */
export const WORKER_SPEC_PREFIX = '[Supervised Gian Worker] ';

/** The task itself, without the boilerplate; null for any other message. */
export function workerTaskText(value: string): string | null {
  if (!value.startsWith(WORKER_SPEC_PREFIX)) return null;
  const split = value.indexOf('\n\n');
  const spec = (split >= 0 ? value.slice(split + 2) : value.slice(WORKER_SPEC_PREFIX.length)).trim();
  return spec || null;
}
