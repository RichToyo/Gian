import { useContext, useEffect, useMemo, useState } from 'react';
import { LineCounts } from './DocParts.js';
import type { Session } from '@gian/shared';
import { formatDayTime } from '@gian/chat-ui';
import { Bot, Circle, CircleCheck, Diff, Plug, Timer } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { ChatPanelOpenContext } from '../presentation/chat-panel.js';
import { projectSessionContext, type AgentRunDisplayItem } from '../presentation/session-context.js';
import { projectTurnDiff } from '../presentation/turn-diff.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
import { useAssistantJob } from '../controllers/use-assistant-job.js';
import {
  cancelPaJob,
  loadPaConnectors,
  type PaAssignment,
  type PaConnectorBinding,
  type PaJobDetail,
} from '../assistants/pa-client.js';
import { interactionDetail } from '../assistants/interaction-detail.js';
import { confirm, toast } from '../feedback.js';
import type { TranscriptItem } from '../types.js';
import { MarkdownText } from '../transcript/items.js';
import { AgentLogo } from './AgentLogo.js';
import { workStatus } from '../presentation/work-status.js';
import { Button, EmptyLine, OpenRow, Row, Section, Status, tip } from '../ui/index.js';
import '../styles/chat-status.css';

export type WorkerState = 'working' | 'needs-you' | 'awaiting-reply' | 'set-aside' | 'waiting' | 'done' | 'failed' | 'stopped' | 'ended';

/** A Worker's state in a word; one of them says more than its look. */
const workerWord = (state: WorkerState, t: (key: string) => string): string =>
  t(state === 'awaiting-reply' ? 'chatStatus.worker.awaiting-reply' : `status.${workStatus(state)}`);

/** A Worker's state in a list of Workers. */
export function WorkerWord({ state }: { state: WorkerState }) {
  const t = useT();
  return <Status state={workStatus(state)}>{workerWord(state, t)}</Status>;
}

export interface WorkerRow {
  id: string;
  sessionId: string;
  title: string;
  agentName: string;
  proxy: string | null;
  state: WorkerState;
}

/** A Worker's state: what its assignment says, refined by its chat while it
 *  is still assigned (a pending approval or question means it needs you). */
export function workerState(assignment: PaAssignment, session: Session | undefined, awaitingReply = false): WorkerState {
  // A Worker that finished by asking something waits for an answer.
  if (assignment.status === 'completed') return awaitingReply ? 'awaiting-reply' : 'done';
  if (assignment.status === 'failed') return 'failed';
  if (assignment.status === 'stopped') return 'stopped';
  if (assignment.status === 'unknown') return 'ended';
  if (assignment.waitingForDecision) return 'set-aside';
  if (session?.status === 'pending') return 'needs-you';
  if (session?.status === 'running') return 'working';
  return 'waiting';
}

/** Assignments whose Worker finished by asking something and has not been
 *  sent anything since (its result carries `awaitingReply`). */
export function awaitingReplyIds(detail: PaJobDetail): Set<string> {
  const latest = new Map<string, string>();
  for (const assignment of [...detail.assignments].sort((a, b) => a.createdAt - b.createdAt)) {
    latest.set(assignment.sessionId, assignment.id);
  }
  const ids = new Set<string>();
  for (const event of detail.events ?? []) {
    const payload = event.payload as Record<string, unknown>;
    if (event.kind !== 'worker.completed' || payload.awaitingReply !== true) continue;
    const id = typeof payload.assignmentId === 'string' ? payload.assignmentId : null;
    const assignment = id ? detail.assignments.find(candidate => candidate.id === id) : undefined;
    if (assignment && assignment.status === 'completed' && latest.get(assignment.sessionId) === assignment.id) ids.add(assignment.id);
  }
  return ids;
}

export function workerRows(
  detail: PaJobDetail,
  find: (sessionId: string) => Session | undefined,
): WorkerRow[] {
  const awaiting = awaitingReplyIds(detail);
  return detail.assignments.map(assignment => {
    const session = find(assignment.sessionId);
    return {
      id: assignment.id,
      sessionId: assignment.sessionId,
      title: assignment.title || session?.name || assignment.sessionId,
      agentName: session?.agent_name ?? assignment.agentId ?? '',
      proxy: session?.proxy_plugin_id ?? null,
      state: workerState(assignment, session, awaiting.has(assignment.id)),
    };
  });
}

/** The first line of a note or report worth showing: list, heading and
 *  quote markers dropped, and a label-only line ("Result:", or an Agent
 *  echoing a tool name such as "pa.progress:") skipped for what follows. */
export function oneLine(value: unknown, limit = 120): string {
  const text = typeof value === 'string' ? value : '';
  const lines = text.split('\n')
    .map(part => part.trim().replace(/^(?:[-*+]\s+|#{1,6}\s+|>\s*)/, '').trim())
    .filter(Boolean);
  const line = lines.find(part => !/^[\p{L}\p{N}_. -]{1,40}:$/u.test(part)) ?? lines[0] ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** "- [x] Step" lines of a plan, in order. */
export function planChecklist(markdown: string): Array<{ done: boolean; text: string }> {
  return [...markdown.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/gm)]
    .map(match => ({ done: match[1] !== ' ', text: match[2]!.trim() }));
}

/** What a Worker is doing (mockup Summary): its request when it needs
 *  you, else its latest progress note or final report. */
function workerNow(
  worker: WorkerRow,
  job: PaJobDetail,
  t: (key: string) => string,
): string {
  if (worker.state === 'needs-you') {
    const ask = (job.interactions ?? []).find(interaction => interaction.sessionId === worker.sessionId);
    if (ask?.question) return t('chatStatus.worker.question');
    const command = ask ? oneLine(interactionDetail(ask), 80) : '';
    if (command) return t('chatStatus.worker.asks').replace('{command}', command);
  }
  if (worker.state === 'set-aside') return t('chatStatus.worker.setAsideNow');
  const mine = (job.events ?? []).filter(event => event.source === 'worker'
    && (event.key === `settled:${worker.id}`
      || event.payload['assignmentId'] === worker.id || event.payload['sessionId'] === worker.sessionId));
  for (let index = mine.length - 1; index >= 0; index -= 1) {
    const payload = mine[index]!.payload;
    const text = oneLine(payload['report']) || oneLine(payload['summary']) || oneLine(payload['note'])
      || oneLine(payload['text']) || oneLine(payload['description']);
    if (text) return text;
  }
  return workerWord(worker.state, t);
}
/** When the running turn started: its last turn-start marker. */
export function turnStartedAt(items: TranscriptItem[]): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === 'turn-start') return item.ts;
    if (item.kind === 'turn-end') return null;
  }
  return null;
}

/** "45s", "2m", "1h 5m". */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

function providerName(provider: AgentRunDisplayItem['provider']): string {
  if (provider === 'claude') return 'Claude';
  if (provider === 'codex') return 'Codex';
  if (provider === 'zcode') return 'ZCode';
  return 'Kimi';
}

/** What a chat is doing in one word (owner rule 2026-12-05: only Running,
 *  Needs you and Failed; a conversation at rest has no word, never "Idle").
 *  Running carries the current turn's time. */
export function chatStateWord(
  session: Pick<Session, 'status'>,
  items: TranscriptItem[],
  now: number,
  t: (key: string) => string,
): { key: 'running' | 'needs' | 'failed'; text: string; tone: 'busy' | 'attention' | 'failed' } | null {
  if (session.status === 'running') {
    const since = turnStartedAt(items);
    return {
      key: 'running',
      text: since === null ? t('chatStatus.running') : t('chatStatus.runningFor').replace('{time}', elapsed(now - since)),
      tone: 'busy',
    };
  }
  if (session.status === 'pending') return { key: 'needs', text: t('chatStatus.needsYou'), tone: 'attention' };
  if (session.status === 'error') return { key: 'failed', text: t('chatStatus.failed'), tone: 'failed' };
  return null;
}

export interface StatusSource {
  session: Session;
  items: TranscriptItem[];
  planText?: string;
  planCompleted?: boolean;
  planStatus?: 'active' | 'paused' | 'completed';
  planTurn?: number;
  /** The chat's assistant job when the owner already reads it; omitted,
   *  the status reads it itself. */
  job?: PaJobDetail | null;
}

/** What a conversation's status reads. */
export function useStatusModel(source: StatusSource) {
  const { session, items, planText, planCompleted, planStatus, planTurn, job: givenJob } = source;
  const directory = useSessionDirectory();
  const fetchedJob = useAssistantJob(givenJob === undefined ? session.id : null);
  const job = givenJob === undefined ? fetchedJob : givenJob;
  const context = useMemo(
    () => projectSessionContext({
      items, planText, planCompleted, planStatus, planTurn, sessionId: session.id,
    }),
    [items, planText, planCompleted, planStatus, planTurn, session.id],
  );
  const diff = useMemo(() => projectTurnDiff(items), [items]);
  const workers = useMemo(
    () => (job ? workerRows(job, directory?.find ?? (() => undefined)) : []),
    [job, directory],
  );
  const jobId = job?.job.id ?? null;
  const [connectors, setConnectors] = useState<PaConnectorBinding[]>([]);
  useEffect(() => {
    setConnectors([]);
    if (!jobId) return;
    const controller = new AbortController();
    loadPaConnectors(jobId, controller.signal)
      .then(result => setConnectors(result.bindings))
      .catch(() => undefined);
    return () => controller.abort();
  }, [jobId]);
  const running = session.status === 'running';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [running]);
  const count = (state: WorkerState) => workers.filter(worker => worker.state === state).length;
  return {
    job,
    workers,
    context,
    diff,
    connectors,
    now,
    running,
    working: count('working'),
    done: count('done'),
    diffAdd: diff?.files.reduce((sum, file) => sum + file.add, 0) ?? 0,
    diffDel: diff?.files.reduce((sum, file) => sum + file.del, 0) ?? 0,
  };
}

type StatusModel = ReturnType<typeof useStatusModel>;

/** Whether one of the sections below has something to say. */
export const saysSomething = ({ job, context, diff }: StatusModel): boolean => !!job || !!context.plan || context.agents.length > 0 || !!diff;

/** What a conversation has beyond who works there (v0.8.5): its Workers, plan,
 *  subagents and changed files, each a section when there is something in it. */
export function StatusSections({ model, onShowLastTurn }: {
  model: StatusModel;
  /** Opens one file in Changes, pinned to the last turn. */
  onShowLastTurn: (turn: number, path: string) => void;
}) {
  const t = useT();
  const directory = useSessionDirectory();
  const openChatPanel = useContext(ChatPanelOpenContext);
  const { job, workers, context, diff, connectors, now, diffAdd, diffDel } = model;
  const stopJob = async (jobId: string) => {
    const ok = await confirm({
      title: t('chatStatus.stop'),
      message: t('chatStatus.stopConfirm'),
      confirmLabel: t('chatStatus.stop'),
      danger: true,
    });
    if (!ok) return;
    try {
      const result = await cancelPaJob(jobId);
      if (result.stopErrors.length > 0) {
        toast({ kind: 'warning', message: t('chatStatus.stopFailed').replace('{errors}', result.stopErrors.join('; ')) });
      }
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };
  const assignmentOf = (id: string): PaAssignment | undefined => job?.assignments.find(entry => entry.id === id);
  const checklist = context.plan ? planChecklist(context.plan.markdown) : [];
  const followUps = (job?.timers ?? []).filter(timer => timer.status === 'scheduled').sort((a, b) => a.dueAt - b.dueAt);
  return (
    <>
      {job && (
        <Section title={t('chatStatus.section.workers')} data-testid="cs-workers"
                 aside={workers.length > 0 && <span>{t('chatStatus.workersCount').replace('{working}', String(model.working)).replace('{done}', String(model.done))}</span>}>
          {workers.length === 0 && <EmptyLine>{t('chatStatus.workers.none')}</EmptyLine>}
          {workers.map(worker => {
            const assignment = assignmentOf(worker.id);
            const meta = [
              worker.agentName,
              assignment?.effort ? assignment.effort.charAt(0).toUpperCase() + assignment.effort.slice(1) : null,
              assignment
                ? worker.state === 'working' || worker.state === 'needs-you' || worker.state === 'waiting' || worker.state === 'awaiting-reply'
                  || worker.state === 'set-aside'
                  ? elapsed(now - assignment.createdAt)
                  : t('chatStatus.took').replace('{time}', elapsed(assignment.updatedAt - assignment.createdAt))
                : null,
            ].filter(Boolean).join(' · ');
            return (
              <OpenRow
                key={worker.id}
                openTestId={`cs-worker-${worker.id}`}
                leading={<AgentLogo proxy={worker.proxy} fallback={worker.agentName} size={16} />}
                label={worker.title}
                help={<><span>{workerNow(worker, job, t)}</span>{meta && <span>{meta}</span>}</>}
                end={<WorkerWord state={worker.state} />}
                onOpen={directory ? () => { directory.open(worker.sessionId); } : undefined}
              />
            );
          })}
        </Section>
      )}
      {followUps.length > 0 && (
        <Section title={t('chatStatus.section.followUps')} data-testid="cs-followups">
          {followUps.map(timer => (
            <Row key={timer.id} inline className="is-line" leading={<Timer aria-hidden />} label={timer.note || t('chatStatus.followUp')}
                 help={`${formatDayTime(timer.dueAt)} · ${t('chatStatus.in').replace('{time}', elapsed(Math.max(0, timer.dueAt - now)))}`} />
          ))}
        </Section>
      )}
      {job && connectors.length > 0 && (
        <Section title={t('chatStatus.section.connectors')} data-testid="cs-connectors">
          {connectors.map(binding => (
            <Row key={binding.id} inline className="is-line" leading={<Plug aria-hidden />} label={binding.name}
                 help={`${t(binding.wake ? 'chatStatus.connector.wakes' : 'chatStatus.connector.records')} · ${t('chatStatus.connector.none')}`} />
          ))}
        </Section>
      )}
      {context.plan && (
        <Section title={t('chatStatus.section.plan')} data-testid="cs-plan"
                 aside={context.plan.totalSteps > 0 && <span>{context.plan.completedSteps} / {context.plan.totalSteps}</span>}>
          {checklist.length > 0 ? (
            <ul className="cs-steps">
              {checklist.map((step, index) => (
                <li key={index} data-done={step.done || undefined}>
                  {step.done ? <CircleCheck aria-hidden /> : <Circle aria-hidden />}
                  <span>{step.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="cs-plan approval-plan-md"><MarkdownText>{context.plan.markdown}</MarkdownText></div>
          )}
        </Section>
      )}
      {context.agents.length > 0 && (
        <Section title={t('chatStatus.section.agents')} aside={<span>{context.completedAgents} / {context.agents.length}</span>} data-testid="cs-agents">
          {context.agents.slice(0, 8).map(agent => (
            <OpenRow
              key={agent.id}
              leading={<Bot aria-hidden />}
              label={agent.agentType || providerName(agent.provider)}
              help={<><span>{agent.description}</span>{agent.agentType && <span>{providerName(agent.provider)}</span>}</>}
              end={<Status state={workStatus(agent.status)} />}
              onOpen={openChatPanel ? () => openChatPanel({ kind: 'agent', id: agent.id }) : undefined}
            />
          ))}
        </Section>
      )}
      {diff && (
        <Section title={t('chatStatus.section.changes')} data-testid="cs-changes">
          <OpenRow
            leading={<Diff aria-hidden />}
            label={t(diff.files.length === 1 ? 'chatStatus.changes.one' : 'chatStatus.changes.many').replace('{n}', String(diff.files.length))}
            end={<LineCounts added={diffAdd} removed={diffDel} />}
            tips={tip(diff.files.map(file => file.path).join('\n'))}
            onOpen={() => onShowLastTurn(diff.turn, diff.files[0]!.path)}
          />
        </Section>
      )}
      {job && job.job.status !== 'done' && job.job.status !== 'cancelled' && (
        <Section>
          <div className="ui-section-acts">
            <Button size="sm" variant="danger-soft" data-testid="cs-stop-job" onClick={() => { void stopJob(job.job.id); }}>
              {t('chatStatus.stop')}
            </Button>
          </div>
        </Section>
      )}
    </>
  );
}
