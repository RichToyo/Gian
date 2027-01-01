import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, ListChecks } from 'lucide-react';
import { formatDayTime, type PaBotActivityView, type PaTaskSummary } from '@gian/shared';
import { cancelPaJob } from '../assistants/pa-client.js';
import { isTaskOpen, takeTaskFocus, toggleTask, useActivityUi, useFirstOpen } from '../bots/activity-ui.js';
import { useBotAgents } from '../bots/bots-store.js';
import { refreshBotLifecycle, useBotLifecycle, type BotLifecycle } from '../bots/bot-lifecycle.js';
import type { BotDetail, BotWorkItem, BotWorker } from '../bots/bots-client.js';
import { NeedsYou } from '../bots/OwnerQuestion.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch } from '../operations/use-operations.js';
import { frequencySummary } from '../presentation/schedule.js';
import { workStatus } from '../presentation/work-status.js';
import { workerState } from '../conversations/sidebar-model.js';
import { Alert, Button, EmptyLine, EmptyState, OpenRow, Row, Section, Status } from '../ui/index.js';
import { countsWork, useHostFeatures } from '../utils/host-features.js';
import { activeWorker, sessionsWaiting, waitingWith } from './bot-sessions.js';
import { EarlierDeadlines, useDeadlineWords } from './task-deadlines.js';
import { cancelOldTask, onePerWorker, TidyUp, workerSign, workWords } from './task-work.js';
import { WorkerStatus } from './status.js';

interface DrawerJob {
  id: string;
  title: string;
  goal: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  outcome: string;
  summary: string;
}

const finishedJob = (job: BotWorkItem) => ['done', 'failed', 'cancelled'].includes(job.status);

function fromWorkItem(job: BotWorkItem): DrawerJob {
  return {
    id: job.id,
    title: job.title,
    goal: job.goal,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    outcome: job.outcome ?? '',
    summary: job.summary ?? '',
  };
}

function fromActivity(job: PaTaskSummary): DrawerJob {
  return {
    id: job.id,
    title: job.title,
    goal: job.goal,
    status: job.state,
    createdAt: job.startedAt,
    updatedAt: job.finishedAt ?? job.updatedAt,
    outcome: job.state,
    summary: job.outcome?.summary ?? '',
  };
}

function mergeJobs(primary: DrawerJob[], fallback: DrawerJob[]): DrawerJob[] {
  const jobs = new Map(primary.map(job => [job.id, job]));
  for (const job of fallback) {
    const current = jobs.get(job.id);
    jobs.set(job.id, current ? {
      ...current,
      goal: current.goal || job.goal,
      summary: current.summary || job.summary,
      outcome: current.outcome || job.outcome,
      updatedAt: current.updatedAt || job.updatedAt,
    } : job);
  }
  return [...jobs.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function formatDrawerDuration(from: number | string, to: number | string): string {
  const start = typeof from === 'string' ? Date.parse(from) : from;
  const end = typeof to === 'string' ? Date.parse(to) : to;
  if (!start || !Number.isFinite(start) || !Number.isFinite(end)) return '';
  const minutes = Math.max(0, Math.floor((end - start) / 60_000));
  if (minutes < 1) return '<1m';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return `${days}d${hours ? ` ${hours}h` : ''}`;
  if (hours > 0) return `${hours}h${rest ? ` ${rest}m` : ''}`;
  return `${minutes}m`;
}

export function useDrawerClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

interface WorkerContext {
  agents: ReturnType<typeof useBotAgents>;
  waitingSessions: ReadonlySet<string>;
  now: number;
  openWorkerId: string | null;
  onOpenWorker: (sessionId: string) => void;
  botId: string;
  /** What the Host counts; null: it doesn't. */
  lifecycle: BotLifecycle | null;
}

/** A Worker of a job, or one without a job: a click opens its conversation. */
function WorkerRow({ worker, agents, waitingSessions, now, openWorkerId, onOpenWorker, lifecycle }: { worker: BotWorker } & WorkerContext) {
  const t = useT();
  const dispatch = useOperationDispatch();
  // Set aside: nothing runs, somebody has to send or remove its message.
  const setAside = !!worker.waitingForDecision;
  const running = activeWorker(worker);
  const state = worker.status === 'pending' || (worker.status === 'active' && waitingSessions.has(worker.sessionId))
    ? 'needs' as const
    : worker.status === 'active' ? 'working' as const : workerState(worker.status === 'completed' ? 'done' : worker.status);
  // One that waits for the owner says so already.
  const sign = setAside || state === 'needs' ? null : workerSign(worker, lifecycle, now, t);
  const facts = [
    agents.find(agent => agent.id === worker.agentId)?.name, worker.model ?? worker.modelId, worker.effort,
    formatDrawerDuration(worker.createdAt, running ? now : worker.updatedAt),
  ].filter(Boolean).join(' · ');
  return (
    <OpenRow
      data-testid={`botpane-worker-${worker.sessionId}`}
      label={worker.title}
      help={<>
        <span>{facts}</span>
        {sign && <span className="is-report" data-testid="botpane-worker-sign" data-sign={sign.state}>{sign.words}</span>}
        {setAside && <span className="is-report" data-testid="botpane-worker-set-aside">{t('chatStatus.worker.setAsideNow')}</span>}
        {worker.report && <span className="is-report">{worker.report}</span>}
      </>}
      end={sign && sign.state !== 'active' ? <Status state="waiting">{sign.state === 'silent' ? t('bots8.work.silent') : undefined}</Status>
        : <WorkerStatus state={setAside ? 'set-aside' : state} />}
      current={openWorkerId === worker.sessionId}
      onOpen={() => onOpenWorker(worker.sessionId)}
      control={running && !setAside && (
        <Button size="sm" variant="ghost" aria-label={t('bots8.pane.stopWorker')} onClick={() => { void dispatch('session.stop', { sessionId: worker.sessionId }); }}>
          {t('bots8.pane.stop')}
        </Button>
      )}
    />
  );
}

/** A job somebody asked to see (`asked`: which time) comes into view. */
function useBroughtHere(asked: number) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => { if (asked) row.current?.scrollIntoView({ block: 'nearest' }); }, [asked]);
  return row;
}

interface JobRowProps {
  job: DrawerJob;
  asked: number;
  open: boolean;
  onToggle: () => void;
  workers: BotWorker[];
  context: WorkerContext;
}

function OpenJob({ job, asked, open, onToggle, needs, workers, context }: JobRowProps & { needs: boolean }) {
  const t = useT();
  const row = useBroughtHere(asked);
  const [cancelling, setCancelling] = useState(false);
  const doneCount = workers.filter(worker => worker.status === 'completed').length;
  const runningCount = workers.filter(activeWorker).length;
  const { botId, lifecycle, now } = context;
  // A task the Host has not counted yet says nothing about its Workers.
  const item = lifecycle?.work?.get(job.id);
  const count = workers.length > 0
    ? t('bots8.pane.workerProgress').replace('{done}', String(doneCount)).replace('{total}', String(workers.length))
    : t('bots8.pane.noWorkersShort');
  const age = formatDrawerDuration(job.createdAt, now);
  const help = lifecycle
    ? [...(item ? workWords(item, lifecycle.workers?.values() ?? [], now, t) : []), t('bots8.work.openFor').replace('{time}', age)]
    : [count, runningCount > 0 ? t('bots8.pane.runningCount').replace('{n}', String(runningCount)) : null, age].filter(Boolean);
  const cancel = async () => {
    // What was asked is what is done, whatever changes while the question is there.
    const old = item?.old ? item : null;
    const accepted = await confirm({
      title: t('bots8.pane.cancelJob'),
      message: t(old ? 'bots8.work.cancelOld' : 'bots8.pane.cancelConfirm').replace('{title}', job.title),
      confirmLabel: t('bots8.pane.cancelJob'),
      ...(old && { cancelLabel: t('bots8.work.keep') }),
      danger: true,
    });
    if (!accepted) return;
    setCancelling(true);
    try {
      if (old) { await cancelOldTask(botId, old, t); return; }
      const result = await cancelPaJob(job.id);
      if (result.stopErrors.length > 0) toast({ kind: 'warning', message: result.stopErrors.join('; ') });
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setCancelling(false);
    }
  };
  // What waits says so even while the job is closed over it. Open with no Worker on it, as the Host counts them, is no work going on.
  const state = needs ? 'needs' : workers.some(worker => worker.waitingForDecision) ? 'set-aside' : item?.running === 0 ? 'open' : item && job.status === 'waiting' ? 'waiting' : 'working';
  return (
    <OpenRow
      ref={row} data-testid={`botpane-job-${job.id}`} label={job.title} open={open} onOpen={onToggle}
      help={lifecycle ? <span className="is-report">{help.join(' · ')}</span> : help.join(' · ')}
      end={<WorkerStatus state={state} />}
      control={<Button size="sm" variant="ghost" disabled={cancelling} onClick={() => void cancel()}>{t('bots8.pane.cancel')}</Button>}
    >
      {job.goal && <p className="bt-goal">{job.goal}</p>}
      {workers.map(worker => <WorkerRow key={worker.id} worker={worker} {...context} />)}
    </OpenRow>
  );
}

function CompletedJob({ job, asked, open, onToggle, workers, context }: JobRowProps) {
  const row = useBroughtHere(asked);
  const word = [job.status, job.outcome].find(value => value === 'failed' || value === 'cancelled');
  return (
    <OpenRow
      ref={row} data-testid={`botpane-completed-${job.id}`} label={job.title} open={open} onOpen={onToggle}
      help={open ? undefined : job.summary}
      end={<>
        {word && <Status state={workStatus(word as 'failed' | 'cancelled')} />}
        {formatDrawerDuration(job.createdAt, job.updatedAt) || formatDayTime(Date.parse(String(job.updatedAt)))}
      </>}
    >
      {job.summary && <p className="bt-goal">{job.summary}</p>}
      {workers.map(worker => <WorkerRow key={worker.id} worker={worker} {...context} />)}
    </OpenRow>
  );
}

/** So many of what comes and of what is done, until somebody asks for all. */
const FIRST = 5;

/** The rest of a list, or its beginning again. */
function ShowAll({ n, all, onToggle }: { n: number; all: boolean; onToggle: () => void }) {
  const t = useT();
  return n > FIRST ? (
    <div className="ui-section-acts">
      <Button size="sm" variant="ghost" onClick={onToggle}>{all ? t('bots8.pane.showLess') : t('bots8.pane.showAll').replace('{n}', String(n))}</Button>
    </div>
  ) : null;
}

const dayTime = (at: string | number | null | undefined) =>
  (at ? formatDayTime(new Date(at)) : '');

/**
 * A bot's tab "Tasks" (v0.8.5), one list: what waits for the owner, what runs,
 * what comes, what is done. A job is one row that opens in its place; what
 * waits is a question as in the conversation, with the same buttons.
 */
export function BotTaskDrawer({ botId, detail, activity, openWorkerId, onOpenWorker, onOpenSession }: {
  botId: string;
  detail: BotDetail | null;
  activity: PaBotActivityView | null;
  openWorkerId: string | null;
  onOpenWorker: (sessionId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useT();
  const agents = useBotAgents();
  // With a Host that counts the work, its numbers are the only ones.
  const lifecycle = useBotLifecycle(botId, countsWork(useHostFeatures()));
  const counts = lifecycle !== null;
  const workers = useMemo(() => (counts ? onePerWorker(detail?.workers ?? []) : detail?.workers ?? []), [counts, detail?.workers]);
  const workItems = useMemo(() => detail?.workItems ?? [], [detail?.workItems]);
  const openJobs = useMemo(() => mergeJobs(
    workItems.filter(job => job.status === 'open').map(fromWorkItem),
    (activity?.working ?? []).map(fromActivity),
  ), [workItems, activity?.working]);
  const completedJobs = useMemo(() => mergeJobs(
    workItems.filter(finishedJob).map(fromWorkItem),
    (activity?.done ?? []).map(fromActivity),
  ), [workItems, activity?.done]);
  const needs = useMemo(() => waitingWith(activity, detail), [activity, detail]);
  const waitingSessions = useMemo(() => sessionsWaiting(needs), [needs]);
  const pendingWorkers = workers.filter(worker => worker.status === 'pending' && !waitingSessions.has(worker.sessionId));
  const openIds = new Set(openJobs.map(job => job.id));
  const failedWorkers = workers.filter(worker => worker.status === 'failed' && worker.jobId && openIds.has(worker.jobId));
  const assignedIds = new Set([...openJobs, ...completedJobs].map(job => job.id));
  const standalone = workers.filter(worker => activeWorker(worker) && (!worker.jobId || !assignedIds.has(worker.jobId)));
  const hasAttention = needs.length + pendingWorkers.length + failedWorkers.length > 0;
  const hasRunning = openJobs.length > 0 || standalone.length > 0;
  const now = useDrawerClock(hasRunning);
  const dueWords = useDeadlineWords(detail?.bot, lifecycle?.deadlines ?? null);
  const deadlines = lifecycle?.deadlines ? dueWords.coming
    : (detail?.followups ?? []).filter(timer => timer.status === 'scheduled').map(timer => ({ id: timer.id, name: timer.note, help: '', at: timer.dueAt }));
  const schedules = (detail?.automations ?? []).filter(schedule => schedule.status === 'active');
  const [allComing, setAllComing] = useState(false);
  const [allDone, setAllDone] = useState(false);
  // "Timeline" on the card of a task: this one, open (activity-ui) and in view.
  const ui = useActivityUi();
  const first = useFirstOpen(botId, openJobs[0]?.id ?? null);
  const [wanted, setWanted] = useState<{ taskId: string; nonce: number } | null>(null);
  useEffect(() => {
    const task = takeTaskFocus(botId);
    if (!task) return;
    setWanted(task);
    if (completedJobs.findIndex(job => job.id === task.taskId) >= FIRST) setAllDone(true);
  }, [ui.focus, botId, completedJobs]);
  const context: WorkerContext = { agents, waitingSessions, now, openWorkerId, onOpenWorker, botId, lifecycle };
  const jobProps = (job: DrawerJob): JobRowProps & { key: string } => ({
    key: job.id, job, context, workers: workers.filter(worker => worker.jobId === job.id),
    asked: wanted?.taskId === job.id ? wanted.nonce : 0,
    open: isTaskOpen(ui, botId, job.id, first), onToggle: () => toggleTask(botId, job.id, first),
  });

  if (detail === null && activity === null) return <EmptyLine busy data-testid="botpane-skeleton">{t('common.loading')}</EmptyLine>;
  // An empty list says so once, and what comes or is done stands under it.
  const quiet = !hasAttention && !hasRunning;
  const count = (n: number) => <span>{n}</span>;
  const coming = [
    ...deadlines.map(timer => ({ ...timer, at: dayTime(timer.at) })),
    ...schedules.map(schedule => ({ id: schedule.id, name: schedule.name, help: frequencySummary(schedule.trigger, t), at: dayTime(schedule.next_run_at) })),
  ];
  return (
    <>
      {(['work', 'workers', 'deadlines'] as const).some(part => lifecycle?.failed.has(part)) && (
        <Alert tone="warning" small data-testid="botpane-work-unread" action={<Button size="sm" onClick={() => void refreshBotLifecycle(botId)}>{t('common.retry')}</Button>}>{t('bots8.work.unread')}</Alert>
      )}
      {hasAttention && (
        <Section title={t('bots8.pane.attention')} aside={count(needs.length + pendingWorkers.length + failedWorkers.length)} data-testid="botpane-attention">
          {needs.map(item => <NeedsYou key={item.id} botId={botId} item={item} worker={workers.find(worker => worker.sessionId === item.sessionId)?.title} onOpen={() => { if (item.sessionId) onOpenSession(item.sessionId); }} />)}
          {pendingWorkers.map(worker => (
            <OpenRow key={worker.id} data-testid={`botpane-pending-${worker.id}`} label={worker.title} help={t('bots8.pane.pendingApproval')}
                     end={<Status state="needs" />} onOpen={() => onOpenWorker(worker.sessionId)} />
          ))}
          {failedWorkers.map(worker => (
            <OpenRow key={worker.id} label={worker.title} help={t('bots8.pane.failedOpen')} end={<Status state="failed" />} onOpen={() => onOpenWorker(worker.sessionId)} />
          ))}
        </Section>
      )}

      {quiet ? (
        <EmptyState kind="cleared" icon={<ListChecks />} data-testid="botpane-empty"
                    title={t('bots8.drawer.empty.title')} description={t('bots8.drawer.empty.body')} />
      ) : hasRunning && (
        <Section title={t('bots8.pane.current')} aside={count(openJobs.length + standalone.length)} data-testid="botpane-current">
          {lifecycle && <TidyUp botId={botId} lifecycle={lifecycle} now={now} />}
          {openJobs.map(job => {
            const { key, ...props } = jobProps(job);
            return <OpenJob key={key} {...props} needs={needs.some(item => item.taskId === job.id) || props.workers.some(worker => worker.status === 'pending' || waitingSessions.has(worker.sessionId))} />;
          })}
          {standalone.length > 0 && (
            <div data-testid="botpane-standalone" role="group" aria-label={t('bots8.pane.standalone')}>
              {openJobs.length > 0 && <p className="bt-sub" aria-hidden>{t('bots8.pane.standalone')}</p>}
              {standalone.map(worker => <WorkerRow key={worker.id} worker={worker} {...context} />)}
            </div>
          )}
        </Section>
      )}

      {coming.length + dueWords.earlier.length > 0 && (
        <Section title={t('bots8.pane.schedules')} aside={count(coming.length)} data-testid="botpane-schedules">
          {(allComing ? coming : coming.slice(0, FIRST)).map(item => (
            <Row key={item.id} inline className="is-line" leading={<CalendarClock aria-hidden />} label={item.name} help={item.help}
                 control={item.at ? <span className="ui-row-help">{item.at}</span> : undefined} />
          ))}
          <ShowAll n={coming.length} all={allComing} onToggle={() => setAllComing(value => !value)} />
          <EarlierDeadlines items={dueWords.earlier} />
        </Section>
      )}

      {completedJobs.length > 0 && (
        <Section title={t('bots8.pane.completedShort')} aside={count(completedJobs.length)} data-testid="botpane-completed-section">
          {(allDone ? completedJobs : completedJobs.slice(0, FIRST)).map(job => {
            const { key, ...props } = jobProps(job);
            return <CompletedJob key={key} {...props} />;
          })}
          <ShowAll n={completedJobs.length} all={allDone} onToggle={() => setAllDone(value => !value)} />
        </Section>
      )}
    </>
  );
}
