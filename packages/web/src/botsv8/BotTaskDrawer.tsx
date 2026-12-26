import { useEffect, useMemo, useState } from 'react';
import { CalendarClock, Check, ChevronDown, ChevronRight, Hand, ListChecks, X } from 'lucide-react';
import type { PaBotActivityView, PaNeedsYouItem, PaTaskSummary } from '@gian/shared';
import { cancelPaJob } from '../assistants/pa-client.js';
import { refreshBotActivity, useBotAgents } from '../bots/bots-store.js';
import { answerBotAsk, type BotDetail, type BotWorkItem, type BotWorker } from '../bots/bots-client.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch } from '../operations/use-operations.js';
import { frequencySummary } from '../presentation/schedule.js';
import { Button, EmptyState, StatusDot } from '../ui/index.js';
import { BotDrawerSkeleton } from './BotSkeleton.js';
import { StatusPill, WorkerStatus } from './status.js';
import { workerState } from '../conversations/sidebar-model.js';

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

const activeWorker = (worker: BotWorker) => worker.status === 'active' || worker.status === 'pending';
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

function useDrawerClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

function NeedsAttentionCard({ botId, item, onOpenSession }: {
  botId: string;
  item: PaNeedsYouItem;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const answer = async (choice: string) => {
    setBusy(true);
    try {
      await answerBotAsk(botId, item.id, choice);
      await refreshBotActivity(botId);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ui-card bp8-ask" data-testid={`botpane-ask-${item.id}`}>
      <strong>{item.title}</strong>
      {item.detail && <span className="bp8-dim">{item.detail}</span>}
      <div className="bp8-ask-actions">
        {item.kind === 'ask' && item.options.map((option, index) => (
          <Button key={option} size="sm" variant={index === 0 ? 'primary' : 'secondary'} disabled={busy} onClick={() => void answer(option)}>{option}</Button>
        ))}
        {(item.kind === 'approval' || item.options.length === 0) && item.sessionId && (
          <Button size="sm" variant="secondary" onClick={() => onOpenSession(item.sessionId!)}>{t('bots8.pane.open')}</Button>
        )}
      </div>
    </div>
  );
}

function WorkerRow({ worker, agentName, needsAttention, now, open, onOpen }: {
  worker: BotWorker;
  agentName: string | null;
  needsAttention: boolean;
  now: number;
  open: boolean;
  onOpen: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  // Set aside: nothing runs, somebody has to send or remove its message.
  const setAside = !!worker.waitingForDecision;
  const running = activeWorker(worker);
  // B-02: a dot with a tooltip; a chip only for Needs you and Failed.
  const state = worker.status === 'pending' || (worker.status === 'active' && needsAttention)
    ? 'waiting' as const
    : worker.status === 'active' ? 'working' as const : workerState(worker.status === 'completed' ? 'done' : worker.status);
  const metadata = [agentName, worker.model ?? worker.modelId, worker.effort].filter(Boolean).join(' · ');
  const duration = formatDrawerDuration(worker.createdAt, running ? now : worker.updatedAt);
  return (
    <div className={`bp8-worker-row${open ? ' on' : ''}`} data-testid={`botpane-worker-${worker.sessionId}`}>
      <button type="button" className="bp8-worker-open" onClick={onOpen}>
        <span className="bp8-worker-top">
          <strong>{worker.title}</strong>
          <span className="bp8-worker-status">{setAside ? <StatusPill status="waiting" /> : <WorkerStatus state={state} />}</span>
        </span>
        <span className="bp8-worker-meta">
          {[metadata, duration].filter(Boolean).join(' · ')}
        </span>
        {setAside && <span className="bp8-worker-report" data-testid="botpane-worker-set-aside">{t('chatStatus.worker.setAsideNow')}</span>}
        {worker.report && <span className="bp8-worker-report">{worker.report}</span>}
      </button>
      {running && !setAside && (
        <Button size="sm" variant="ghost" className="bp8-worker-stop" aria-label={t('bots8.pane.stopWorker')}
                onClick={event => { event.stopPropagation(); void dispatch('session.stop', { sessionId: worker.sessionId }); }}>
          {t('bots8.pane.stop')}
        </Button>
      )}
    </div>
  );
}

function OpenJobCard({ job, workers, agents, waitingSessions, now, openWorkerId, onOpenWorker }: {
  job: DrawerJob;
  workers: BotWorker[];
  agents: ReturnType<typeof useBotAgents>;
  waitingSessions: ReadonlySet<string>;
  now: number;
  openWorkerId: string | null;
  onOpenWorker: (sessionId: string) => void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const doneCount = workers.filter(worker => worker.status === 'completed').length;
  const runningCount = workers.filter(activeWorker).length;
  const count = workers.length > 0
    ? t('bots8.pane.workerProgress').replace('{done}', String(doneCount)).replace('{total}', String(workers.length))
    : t('bots8.pane.noWorkersShort');
  const cancel = async () => {
    const accepted = await confirm({
      title: t('bots8.pane.cancelJob'),
      message: t('bots8.pane.cancelConfirm').replace('{title}', job.title),
      confirmLabel: t('bots8.pane.cancelJob'),
      danger: true,
    });
    if (!accepted) return;
    setCancelling(true);
    try {
      const result = await cancelPaJob(job.id);
      if (result.stopErrors.length > 0) toast({ kind: 'warning', message: result.stopErrors.join('; ') });
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setCancelling(false);
    }
  };
  return (
    <article className="ui-card bp8-job" data-testid={`botpane-job-${job.id}`}>
      <div className="bp8-job-head">
        <button type="button" className="bp8-job-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          <span className="bp8-job-title"><StatusDot tone="success" pulse className="bp8-job-dot" /><strong>{job.title}</strong></span>
          <span className="bp8-dim">{[count, runningCount > 0 ? t('bots8.pane.runningCount').replace('{n}', String(runningCount)) : null, formatDrawerDuration(job.createdAt, now)].filter(Boolean).join(' · ')}</span>
        </button>
        <Button size="sm" variant="ghost" className="bp8-job-cancel" disabled={cancelling} onClick={() => void cancel()}>{t('bots8.pane.cancel')}</Button>
        {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      </div>
      {expanded && <p className="bp8-job-goal">{job.goal}</p>}
      {workers.length > 0 && (
        <div className="bp8-job-bar" role="progressbar" aria-valuemin={0} aria-valuemax={workers.length} aria-valuenow={doneCount} aria-label={count}>
          <i style={{ width: `${Math.round((doneCount / workers.length) * 100)}%` }} />
        </div>
      )}
      <div className="bp8-job-workers">
        {workers.map(worker => (
          <WorkerRow key={worker.id} worker={worker} now={now} open={openWorkerId === worker.sessionId}
                     agentName={agents.find(agent => agent.id === worker.agentId)?.name ?? null}
                     needsAttention={waitingSessions.has(worker.sessionId)} onOpen={() => onOpenWorker(worker.sessionId)} />
        ))}
      </div>
    </article>
  );
}

function CompletedJob({ job, workers, agents, waitingSessions, now, openWorkerId, onOpenWorker }: {
  job: DrawerJob;
  workers: BotWorker[];
  agents: ReturnType<typeof useBotAgents>;
  waitingSessions: ReadonlySet<string>;
  now: number;
  openWorkerId: string | null;
  onOpenWorker: (sessionId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const failed = job.status === 'failed' || job.status === 'cancelled' || job.outcome === 'failed' || job.outcome === 'cancelled';
  return (
    <article className="bp8-completed-job" data-testid={`botpane-completed-${job.id}`}>
      <button type="button" className="bp8-completed-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        <span className="bp8-completed-icon" data-failed={failed ? 'true' : undefined} aria-hidden>{failed ? <X /> : <Check />}</span>
        <span className="bp8-completed-main">
          <strong>{job.title}</strong>
          {job.summary && <span className="bp8-dim">{job.summary}</span>}
        </span>
        <span className="bp8-dim bp8-completed-time">{formatDrawerDuration(job.createdAt, job.updatedAt) || new Date(job.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
        {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      </button>
      {expanded && (
        <div className="bp8-completed-detail">
          {job.summary && <p className="bp8-job-goal">{job.summary}</p>}
          {workers.map(worker => (
            <WorkerRow key={worker.id} worker={worker} now={now} open={openWorkerId === worker.sessionId}
                       agentName={agents.find(agent => agent.id === worker.agentId)?.name ?? null}
                       needsAttention={waitingSessions.has(worker.sessionId)} onOpen={() => onOpenWorker(worker.sessionId)} />
          ))}
        </div>
      )}
    </article>
  );
}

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
  const workers = useMemo(() => detail?.workers ?? [], [detail?.workers]);
  const workItems = useMemo(() => detail?.workItems ?? [], [detail?.workItems]);
  const openJobs = useMemo(() => mergeJobs(
    workItems.filter(job => job.status === 'open').map(fromWorkItem),
    (activity?.working ?? []).map(fromActivity),
  ), [workItems, activity?.working]);
  const completedJobs = useMemo(() => mergeJobs(
    workItems.filter(finishedJob).map(fromWorkItem),
    (activity?.done ?? []).map(fromActivity),
  ), [workItems, activity?.done]);
  const needs = useMemo<PaNeedsYouItem[]>(() => {
    const items = [...(activity?.needsYou ?? [])];
    const seen = new Set(items.map(item => item.id));
    for (const ask of detail?.asks ?? []) {
      if (ask.status !== 'open' || seen.has(ask.id)) continue;
      items.push({
        kind: 'ask', id: ask.id, title: ask.question, detail: '', options: ask.options, at: new Date(ask.createdAt).getTime(),
        taskId: ask.jobId || null, sessionId: ask.sessionId || null, interactionId: ask.interactionId || null,
      });
    }
    return items;
  }, [activity?.needsYou, detail?.asks]);
  const waitingSessions = useMemo(() => new Set(needs.flatMap(item => item.sessionId ? [item.sessionId] : [])), [needs]);
  const pendingWorkers = workers.filter(worker => worker.status === 'pending' && !waitingSessions.has(worker.sessionId));
  const openIds = new Set(openJobs.map(job => job.id));
  const failedWorkers = workers.filter(worker => worker.status === 'failed' && worker.jobId && openIds.has(worker.jobId));
  const assignedIds = new Set([...openJobs, ...completedJobs].map(job => job.id));
  const standalone = workers.filter(worker => activeWorker(worker) && (!worker.jobId || !assignedIds.has(worker.jobId)));
  const hasAttention = needs.length + pendingWorkers.length + failedWorkers.length > 0;
  const hasRunning = openJobs.length > 0 || standalone.length > 0;
  const now = useDrawerClock(hasRunning);
  const deadlines = (detail?.followups ?? []).filter(timer => timer.status === 'scheduled');
  const schedules = (detail?.automations ?? []).filter(schedule => schedule.status === 'active');
  const scheduleCount = deadlines.length + schedules.length;
  const [schedulesOpen, setSchedulesOpen] = useState(scheduleCount <= 2);
  useEffect(() => setSchedulesOpen(scheduleCount <= 2), [botId, scheduleCount]);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const shownCompleted = showAll ? completedJobs : completedJobs.slice(0, 5);
  const workerProps = { agents, waitingSessions, now, openWorkerId, onOpenWorker };

  // Nothing loaded yet (B-04): skeleton rows, not an empty drawer.
  if (detail === null && activity === null) return <BotDrawerSkeleton />;
  const quiet = !hasAttention && !hasRunning;
  return (
    <>
      {hasAttention && (
        <section className="bp8-sec" data-testid="botpane-attention">
          <h4 className="bp8-sec-head"><Hand aria-hidden /><span>{t('bots8.pane.attention')}</span><span className="bp8-sec-n">{needs.length + pendingWorkers.length + failedWorkers.length}</span></h4>
          {needs.map(item => <NeedsAttentionCard key={item.id} botId={botId} item={item} onOpenSession={onOpenSession} />)}
          {pendingWorkers.map(worker => (
            <div className="ui-card bp8-ask" key={worker.id} data-testid={`botpane-pending-${worker.id}`}>
              <strong>{worker.title}</strong>
              <span className="bp8-dim">{t('bots8.pane.pendingApproval')}</span>
              <div className="bp8-ask-actions"><Button size="sm" variant="secondary" onClick={() => onOpenWorker(worker.sessionId)}>{t('bots8.pane.open')}</Button></div>
            </div>
          ))}
          {failedWorkers.map(worker => (
            <button type="button" className="ui-card bp8-ask bp8-attention-failed" key={worker.id} onClick={() => onOpenWorker(worker.sessionId)}>
              <strong>{worker.title}</strong><span className="bp8-dim">{t('bots8.pane.failedOpen')}</span>
            </button>
          ))}
        </section>
      )}

      {(quiet || hasRunning) && <section className="bp8-sec" data-testid="botpane-current">
        {quiet ? (
          // B-01: a designed empty state instead of a bare "Nothing in progress.".
          <EmptyState kind="cleared" className="bp8-empty-state" icon={<ListChecks />} data-testid="botpane-empty"
                      title={t('bots8.drawer.empty.title')} description={t('bots8.drawer.empty.body')} />
        ) : (
          <h4 className="bp8-sec-head"><span>{t('bots8.pane.current')}</span>{hasRunning && <span className="bp8-sec-n">{openJobs.length + standalone.length}</span>}</h4>
        )}
        {openJobs.map(job => (
          <OpenJobCard key={job.id} job={job} workers={workers.filter(worker => worker.jobId === job.id)} {...workerProps} />
        ))}
        {standalone.length > 0 && (
          <div className="ui-card bp8-standalone" data-testid="botpane-standalone">
            <h5>{t('bots8.pane.standalone')}</h5>
            {standalone.map(worker => (
              <WorkerRow key={worker.id} worker={worker} now={now} open={openWorkerId === worker.sessionId}
                         agentName={agents.find(agent => agent.id === worker.agentId)?.name ?? null}
                         needsAttention={waitingSessions.has(worker.sessionId)} onOpen={() => onOpenWorker(worker.sessionId)} />
            ))}
          </div>
        )}
      </section>}

      {(deadlines.length > 0 || schedules.length > 0) && (
        <section className="bp8-sec" data-testid="botpane-schedules">
          <button type="button" className="bp8-sec-head bp8-section-toggle" aria-expanded={schedulesOpen}
                  aria-label={`${t('bots8.pane.schedules')} · ${scheduleCount}`} onClick={() => setSchedulesOpen(value => !value)}>
            <CalendarClock aria-hidden /><span>{t('bots8.pane.schedules')}</span><span className="bp8-sec-n">{scheduleCount}</span>
            {schedulesOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          </button>
          {schedulesOpen && (
            <div className="bp8-schedule-list">
              {deadlines.map(timer => (
                <div className="bp8-line" key={timer.id}><CalendarClock aria-hidden /><span>{timer.note}</span><span className="bp8-dim">{new Date(timer.dueAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span></div>
              ))}
              {schedules.map(schedule => (
                <div className="bp8-line" key={schedule.id}><CalendarClock aria-hidden /><span>{schedule.name}<small>{frequencySummary(schedule.trigger, t)}</small></span><span className="bp8-dim">{schedule.next_run_at ? new Date(schedule.next_run_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''}</span></div>
              ))}
            </div>
          )}
        </section>
      )}

      {completedJobs.length > 0 && (
        <section className="bp8-sec" data-testid="botpane-completed-section">
          <button type="button" className="bp8-sec-head bp8-section-toggle" aria-expanded={completedOpen}
                  aria-label={`${t('bots8.pane.completedShort')} · ${completedJobs.length}`} onClick={() => setCompletedOpen(value => !value)}>
            <Check aria-hidden /><span>{t('bots8.pane.completedShort')}</span><span className="bp8-sec-n">{completedJobs.length}</span>
            {completedOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          </button>
          {completedOpen && (
            <div className="bp8-completed-list">
              {shownCompleted.map(job => (
                <CompletedJob key={job.id} job={job} workers={workers.filter(worker => worker.jobId === job.id)} {...workerProps} />
              ))}
              {completedJobs.length > 5 && (
                <button type="button" className="link8" onClick={() => setShowAll(value => !value)}>
                  {showAll ? t('bots8.pane.showLess') : t('bots8.pane.showAll').replace('{n}', String(completedJobs.length))}
                </button>
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}
