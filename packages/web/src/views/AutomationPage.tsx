import { useEffect, useState } from 'react';

/** The viewer's time zone (an automation in it reads as local time). */
function localZone(): string | null {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null; } catch { return null; }
}
import {
  ArrowRight,
  CalendarClock,
  Clock,
  History,
  LoaderCircle,
  MessageSquare,
  MessageSquareText,
  Pencil,
  Settings,
} from 'lucide-react';
import type { Executor, ScheduleRun, Session } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { useScheduleDetail } from '../controllers/use-schedules.js';
import {
  dayMonthWords,
  frequencySummary,
  misfirePolicyLabelKey,
  nextRunLong,
  runErrorWords,
  runStatusLabelKey,
  runTimeWords,
  scheduleStatusLabelKey,
} from '../presentation/schedule.js';
import { useBots } from '../bots/bots-store.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { DefinitionForm, ScheduleDetailActions } from './ScheduleDetail.js';
import { ScheduleForkTranscript } from './ScheduleForkTranscript.js';
import '../styles/detail-page.css';

/** The run status as a dot and a word (done / failed / waited / running). */
function runTone(run: ScheduleRun): 'done' | 'fail' | 'work' | 'idle' {
  if (run.status === 'succeeded') return 'done';
  if (run.status === 'failed' || run.status === 'interrupted' || run.status === 'unknown') return 'fail';
  if (run.status === 'running' || run.status === 'starting' || run.status === 'waiting_interaction') return 'work';
  return 'idle';
}

/** Runs shown before "All runs". */
const RECENT_RUNS = 5;

/**
 * An automation as a tab (0.7.0 mockup): what it is and who owns it, when
 * it runs, where it sends, what happens if that conversation is busy, the
 * prompt it sends, its recent runs (each opening its turn) and its options.
 * Run now / Pause / Edit at the top; Archive in the options.
 */
export function AutomationPage({
  scheduleId,
  sessions,
  onOpenScheduledTurn,
  onOpenConversation,
}: {
  scheduleId: string;
  sessions: Session[];
  onOpenScheduledTurn: (sessionId: string, runId: string) => void;
  onOpenConversation: (sessionId: string) => void;
}) {
  const t = useT();
  const detail = useScheduleDetail(scheduleId);
  const bots = useBots() ?? [];
  const [editing, setEditing] = useState(false);
  const [allRuns, setAllRuns] = useState(false);
  const [forkView, setForkView] = useState<{ sessionId: string; runId: string; executor: Executor } | null>(null);
  useEffect(() => { setEditing(false); setForkView(null); setAllRuns(false); }, [scheduleId]);

  const schedule = detail.schedule;
  if (!schedule) {
    return (
      <div className="page detail-page" data-testid="automation-page">
        <div className="page-in">
          {detail.error
            ? (
              <div className="spaces-error" role="alert">
                <span>{detail.error}</span>
                <button type="button" className="btn xs" onClick={() => void detail.refresh()}>{t('timer.retry')}</button>
              </div>
            )
            : <div className="timer-state"><span className="spinner" /><span>{t('timer.loading')}</span></div>}
        </div>
      </div>
    );
  }
  const control = sessions.find(session => session.id === schedule.control_session_id) ?? null;
  if (forkView) {
    return (
      <ScheduleForkTranscript
        sessionId={forkView.sessionId}
        runId={forkView.runId}
        scheduleId={schedule.id}
        scheduleName={schedule.name}
        executor={forkView.executor}
        onBack={() => setForkView(null)}
      />
    );
  }
  const bot = bots.find(candidate => candidate.sessionId === schedule.control_session_id) ?? null;
  const agent = schedule.agent_name ?? control?.agent_name ?? control?.executor ?? '';
  const live = schedule.status === 'active';
  const openRun = (run: ScheduleRun) => {
    if (run.execution_mode === 'fork' && run.target_session_id) {
      const plugin = run.resolved_config?.proxy;
      setForkView({
        sessionId: run.target_session_id,
        runId: run.id,
        executor: typeof plugin === 'string' && plugin ? plugin : control?.proxy_plugin_id ?? control?.executor ?? 'claude',
      });
    } else if (run.target_session_id) {
      onOpenScheduledTurn(run.target_session_id, run.id);
    }
  };
  const owner = bot
    ? <span className="owner"><BotAvatar bot={bot} size={16} />{bot.name}</span>
    : (
      <span className="owner">
        <AgentLogo proxy={(control?.proxy_plugin_id ?? control?.executor ?? null) as never} fallback={agent} size={16} />
        {schedule.control_session_title ?? control?.name ?? t('timer.conversation.unknown')}
      </span>
    );
  const recent = allRuns ? detail.runs.runs : detail.runs.runs.slice(0, RECENT_RUNS);
  const moreRuns = detail.runs.runs.length > RECENT_RUNS || detail.runs.nextCursor !== null;
  const ownerName = bot?.name ?? schedule.control_session_title ?? control?.name ?? agent;

  return (
    <div className="page detail-page" data-testid="automation-page">
      <div className="page-in">
        <div className="ph">
          <span className="ph-ico"><CalendarClock aria-hidden /></span>
          <div className="ph-main">
            <h1>{schedule.name}</h1>
            <div className="sub">
              {owner}
              <span className={`pill-st${live ? '' : ' paused'}`} data-testid="automation-status">
                {t(scheduleStatusLabelKey(schedule.status))}
              </span>
            </div>
          </div>
          <div className="ph-acts">
            <ScheduleDetailActions
              schedule={schedule}
              onChanged={() => { void detail.refresh(); void detail.runs.refresh(); }}
              page
            />
            {schedule.status !== 'archived' && schedule.status !== 'completed' && (
              <button type="button" className={`btn sm outline${editing ? ' on' : ''}`} data-testid="automation-edit"
                      aria-pressed={editing} onClick={() => setEditing(value => !value)}>
                <Pencil size={14} aria-hidden />{t('automation.edit')}
              </button>
            )}
          </div>
        </div>

        {editing ? (
          <div className="detail-edit" data-testid="automation-editor">
            <DefinitionForm
              schedule={schedule}
              controlSession={control}
              onOpenConversation={onOpenConversation}
              onSaved={() => { void detail.refresh(); setEditing(false); }}
            />
          </div>
        ) : (
          <>
            <div className="facts">
              <div className="fact" data-testid="automation-when">
                <small><Clock size={14} aria-hidden />{t('automation.when')}</small>
                <b>{frequencySummary(schedule.trigger, t)}</b>
                <p>
                  {t('automation.next').replace('{time}', live ? nextRunLong(schedule.next_run_at, t) : t(scheduleStatusLabelKey(schedule.status)))}
                  <br />
                  {schedule.timezone === localZone()
                    ? t('automation.localTime.here')
                    : t('automation.localTime').replace('{zone}', schedule.timezone)}
                </p>
              </div>
              <div className="fact" data-testid="automation-where">
                <small><MessageSquare size={14} aria-hidden />{t('automation.where')}</small>
                <b>
                  <button type="button" className="linkish" data-testid="schedule-open-chat"
                          onClick={() => onOpenConversation(schedule.control_session_id)}>
                    {owner}
                  </button>
                </b>
                <p>
                  {bot
                    ? t('automation.where.bot').replace('{agent}', agent)
                    : t('automation.where.chat').replace('{workspace}', schedule.workspace_name ?? '—').replace('{agent}', agent)}
                </p>
              </div>
              <div className="fact" data-testid="automation-busy">
                <small><LoaderCircle size={14} aria-hidden />{t(bot ? 'automation.busy.bot' : 'automation.busy.chat')}</small>
                <b>{t(bot ? 'automation.busy.waits' : 'automation.busy.fork')}</b>
                <p>{t(bot ? 'automation.busy.waitsHint' : 'automation.busy.forkHint')}</p>
              </div>
            </div>

            <div className="sec-h"><MessageSquareText size={14} aria-hidden />{t('automation.prompt')}</div>
            <div className="prompt" data-testid="automation-prompt">{schedule.prompt}</div>

            <div className="sec-h">
              <History size={14} aria-hidden />{t('automation.runs')}
              {moreRuns && !allRuns && (
                <span className="r">
                  <button type="button" className="go" data-testid="automation-all-runs" onClick={() => setAllRuns(true)}>
                    {t('automation.runs.all')}
                  </button>
                </span>
              )}
            </div>
            <div className="tbl" data-testid="automation-runs">
              {recent.length === 0 && (
                <div className="tr none">
                  <span className="what">
                    {detail.runs.loading ? t('timer.loading') : live
                      ? t('automation.runs.none').replace('{time}', nextRunLong(schedule.next_run_at, t, Date.now(), { inSentence: true }))
                      : t('timer.runs.empty')}
                  </span>
                </div>
              )}
              {recent.map(run => {
                const canOpen = (run.execution_mode === 'bound_session' || run.execution_mode === 'fork') && run.target_session_id !== null;
                return (
                  <div className="tr" key={run.id} data-testid={`automation-run-${run.id}`}>
                    <span className="when" title={run.started_at ?? run.scheduled_for}>{runTimeWords(run.started_at ?? run.scheduled_for, t)}</span>
                    <span className={`st ${runTone(run)}`}>{t(runStatusLabelKey(run.status))}</span>
                    <span className="what">
                      {run.error_code
                        ? runErrorWords(run.error_code, run.error_message, t)
                        : run.summary ?? (run.trigger_kind === 'manual' ? t('automation.runs.manual') : '—')}
                    </span>
                    {canOpen
                      ? (
                        <button type="button" className="go" data-testid={`schedule-run-open-${run.id}`} onClick={() => openRun(run)}>
                          {run.execution_mode === 'fork' ? t('timer.runs.openTranscript') : t('timer.runs.openTurn')}
                          <ArrowRight size={13} aria-hidden />
                        </button>
                      )
                      : <span />}
                  </div>
                );
              })}
            </div>
            {allRuns && detail.runs.nextCursor ? (
              <button type="button" className="btn xs ghost more-runs" disabled={detail.runs.loadingMore}
                      onClick={() => void detail.runs.loadMore()}>
                {t('timer.loadMore')}
              </button>
            ) : null}

            <div className="sec-h"><Settings size={14} aria-hidden />{t('automation.options')}</div>
            <div className="kvs" data-testid="automation-options">
              <div className="setrow">
                <span><b>{t('automation.missed')}</b><small>{t(misfirePolicyLabelKey(schedule.misfire_policy))}</small></span>
                <span />
              </div>
              <div className="setrow" data-testid="automation-created">
                <span>
                  <b>{t('automation.created')}</b>
                  <small>{t('automation.createdBy').replace('{name}', ownerName).replace('{day}', dayMonthWords(schedule.created_at, t))}</small>
                </span>
                <span />
              </div>
              {schedule.status !== 'archived' && (
                <div className="setrow">
                  <span><b>{t('automation.archive.title')}</b><small>{t('automation.archive.hint')}</small></span>
                  <ScheduleDetailActions
                    schedule={schedule}
                    onChanged={() => { void detail.refresh(); }}
                    only="archive"
                  />
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
