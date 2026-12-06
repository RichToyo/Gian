/**
 * Timer — the top-level management page for conversation-bound Schedules
 * (Issue #51 / ADR-0053). A quiet, compact, work-oriented surface: the first
 * screen IS the five-column list (name/trigger, status, owning conversation,
 * next run, actions). Creation stays prompt-driven: the New scheduled task CTA
 * (list head + empty state, design 04/05/07-B) opens the standard new-session
 * page with a prefilled guidance prompt, and the Schedule itself is still
 * created only by the Gian Tool inside that conversation, behind the
 * Host-enforced confirmation (contract L/M).
 *
 * Data flows: list state lives in useScheduleList (REST + schedule:changed
 * invalidation); every mutation dispatches a schedule.* operation (stable
 * Idempotency-Key, pending policy); a row click opens the detail in panel 2
 * (the shared `.p2` shell, same as the Agents/Custom pages — the list stays
 * mounted beside it, narrow windows swap the list for the panel with a Back
 * affordance).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlarmClock, Archive, CalendarClock, CirclePlay, Pause, Play, Plus } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { ProductExecutor, Session } from '@gian/shared';
import { useBots } from '../bots/bots-store.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { AgentLogo } from '../components/AgentLogo.js';
import type { Schedule, ScheduleStatus } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { confirm } from '../feedback.js';
import { useScheduleList } from '../controllers/use-schedules.js';
import { scheduleEntityKey } from '../operations/schedule.js';
import {
  useOperationDispatch,
  useOperationRun,
  usePendingOperations,
} from '../operations/use-operations.js';
import {
  formatNextRun,
  frequencySummary,
  nextRunWords,
  scheduleStatusLabelKey,
  scheduleStatusReasonLabelKey,
} from '../presentation/schedule.js';
import { ScheduleDetail } from '../views/ScheduleDetail.js';
import { useResizableWidth, type RailLayoutController } from '../components/RailLayout.js';
import { SectionListHead, SectionPage } from './SectionPage.js';
import { SideHead } from '../components/shell/SideHead.js';
import { useContextMenu } from '../components/ContextMenu.js';

/** Media-query hook (same contract as AgentsView): narrow windows (< ~1100px)
 *  swap the list for panel 2. jsdom may lack matchMedia — treat its absence
 *  as "wide". */
/** The list shows what can still run: active and paused automations. A
 *  one-off that already ran (a bot's follow-up) or an archived one is not
 *  listed; its runs stay in its conversation. */
const LISTED_STATUSES: ScheduleStatus[] = ['active', 'paused'];

function stillListed(schedule: Schedule): boolean {
  if (!LISTED_STATUSES.includes(schedule.status)) return false;
  return !(schedule.trigger.kind === 'once' && schedule.last_run_at && !schedule.next_run_at);
}

export function TimerView({
  sessions,
  selectedScheduleId,
  onSelectSchedule,
  onOpenScheduledTurn,
  onOpenConversation,
  onCreateSchedule,
  offline = false,
  railLayout,
  layout = 'section',
  onSchedules,
}: {
  /** Reports the listed automations (their names title the tabs). */
  onSchedules?: (schedules: readonly Schedule[]) => void;
  /** 'section': the list beside the selected automation (one page).
   *  0.7.0 IDE shell: 'list' is the Automations sidebar view, 'detail' an
   *  automation's tab. */
  layout?: 'section' | 'list' | 'detail';
  /** Canonical session list — the detail uses it to resolve the control
   *  conversation (executor for the hidden Fork transcript projection).
   *  Hidden Fork Sessions are never in this list and are never added. */
  sessions: Session[];
  selectedScheduleId: string | null;
  onSelectSchedule: (scheduleId: string | null) => void;
  /** Open a bound-session Run's control conversation, focused on its Turn. */
  onOpenScheduledTurn: (sessionId: string, runId: string) => void;
  /** Open the Schedule's control conversation (no Turn focus). */
  onOpenConversation: (sessionId: string) => void;
  /** New scheduled task CTA: App opens the standard new-session page with the
   *  passed guidance prompt prefilled in the composer (design 05). */
  onCreateSchedule: (prompt: string) => void;
  /** WS disconnected — the list shows its last data behind an offline note. */
  offline?: boolean;
  /** App-owned Panel 1 geometry (shared with Chats). */
  railLayout?: RailLayoutController;
}) {
  const t = useT();
  const fallbackRail = useResizableWidth('rail.w', 272, 200, 480, 'left');
  const rail = railLayout ?? fallbackRail;
  const list = useScheduleList(LISTED_STATUSES);
  const schedules = useMemo(() => list.schedules.filter(stillListed), [list.schedules]);
  const onSchedulesRef = useRef(onSchedules);
  onSchedulesRef.current = onSchedules;
  useEffect(() => { onSchedulesRef.current?.(schedules); }, [schedules]);

  const detail = selectedScheduleId !== null;

  const headActions = (
              <>
                <button
                  type="button"
                  className="btn icon ghost timer-create"
                  data-testid="timer-create"
                  aria-label={t('timer.create')}
                  title={t('timer.create')}
                  onClick={() => onCreateSchedule(t('timer.create.prefill'))}
                >
                  <Plus aria-hidden />
                </button>
              </>
  );
  const listBody = (
    <>
          {offline && (
            <div className="timer-offline" role="status" data-testid="timer-offline">
              {t('timer.offline')}
            </div>
          )}
          <div className="section-list-scroll timer-scroll">
            {list.loading && schedules.length === 0 && (
              <div className="timer-state" data-testid="timer-loading">
                <span className="spinner" />
                <span>{t('timer.loading')}</span>
              </div>
            )}
            {!list.loading && list.error && schedules.length === 0 && (
              <div className="spaces-error" role="alert" data-testid="timer-error">
                <span>{list.error}</span>
                <button type="button" className="btn xs" onClick={() => void list.refresh()}>
                  {t('timer.retry')}
                </button>
              </div>
            )}
            {!list.loading && !list.error && schedules.length === 0 && (
              <div className="empty timer-empty" data-testid="timer-empty">
                <span className="e-ico"><AlarmClock size={24} aria-hidden /></span>
                <span className="e-t">{t('timer.empty.title')}</span>
                <span className="e-d">{t('timer.empty.desc')}</span>
                <button
                  type="button"
                  className="btn primary"
                  data-testid="timer-create-empty"
                  onClick={() => onCreateSchedule(t('timer.create.prefill'))}
                >
                  <Plus size={ICON_SIZE_SMALL} aria-hidden />
                  {t('timer.create')}
                </button>
              </div>
            )}
            {schedules.length > 0 && (layout === 'list'
              ? (
                <OwnerGroups
                  schedules={schedules}
                  sessions={sessions}
                  render={group => (
                    <AutomationRows
                      schedules={group}
                      selectedId={selectedScheduleId}
                      onOpen={onSelectSchedule}
                      onChanged={() => { void list.refresh(); }}
                    />
                  )}
                />
              )
              : (
                <ScheduleList
                  schedules={schedules}
                  selectedId={selectedScheduleId}
                  onOpen={onSelectSchedule}
                  onChanged={() => { void list.refresh(); }}
                />
              ))}
            {list.nextCursor && (
              <div className="timer-more">
                <button
                  type="button"
                  className="btn sm ghost"
                  data-testid="timer-load-more"
                  disabled={list.loadingMore}
                  onClick={() => void list.loadMore()}
                >
                  {list.loadingMore ? t('timer.loading') : t('timer.loadMore')}
                </button>
              </div>
            )}
          </div>
    </>
  );
  const detailPanel = (
      <main className={`main schedule-detail-main${detail ? '' : ' is-empty'}`}
            data-testid={detail ? 'schedule-detail-panel' : 'schedule-detail-empty'}>
        {detail ? (
          <ScheduleDetail
            scheduleId={selectedScheduleId}
            sessions={sessions}
            showBack={false}
            onBack={() => onSelectSchedule(null)}
            onOpenScheduledTurn={onOpenScheduledTurn}
            onOpenConversation={onOpenConversation}
          />
        ) : (
          <div className="section-empty"><p>{t('timer.pickOne')}</p></div>
        )}
      </main>
  );

  if (layout === 'list') {
    return (
      <section className="sv timer-view timer-list-panel" data-testid="timer-view">
        <SideHead title={t('timer.title')}>{headActions}</SideHead>
        {listBody}
      </section>
    );
  }
  if (layout === 'detail') return detailPanel;

  return (
    <SectionPage
      railLayout={rail}
      listLabel={t('timer.title')}
      className="timer-section"
      list={(
        <div className="timer-view timer-list-panel" data-testid="timer-view">
          <SectionListHead title={t('timer.title')} actions={headActions} />
          {listBody}
        </div>
      )}
    >
      {detailPanel}
    </SectionPage>
  );
}

/** The Automations sidebar (mockup): each bot's automations under the bot,
 *  then the conversations' under each conversation. */
function OwnerGroups({ schedules, sessions, render }: {
  schedules: Schedule[];
  sessions: Session[];
  render: (group: Schedule[]) => React.ReactNode;
}) {
  const t = useT();
  const bots = useBots() ?? [];
  const byBot = bots
    .map(bot => ({ bot, items: schedules.filter(schedule => !!bot.sessionId && schedule.control_session_id === bot.sessionId) }))
    .filter(group => group.items.length > 0);
  const botSessions = new Set(byBot.map(group => group.bot.sessionId));
  const conversations = new Map<string, Schedule[]>();
  for (const schedule of schedules) {
    if (botSessions.has(schedule.control_session_id)) continue;
    conversations.set(schedule.control_session_id, [...(conversations.get(schedule.control_session_id) ?? []), schedule]);
  }
  return (
    <div className="timer-groups" data-testid="timer-groups">
      {byBot.map(({ bot, items }) => (
        <div key={bot.id} className="timer-group" data-testid={`timer-group-bot-${bot.id}`}>
          <div className="grp owner">
            <BotAvatar bot={bot} size={16} />
            <span className="grp-name">{bot.name}</span>
            <span className="n">{items.length}</span>
          </div>
          {render(items)}
        </div>
      ))}
      {conversations.size > 0 && byBot.length > 0 && (
        <div className="grp" data-testid="timer-group-conversations">{t('automation.group.conversations')}</div>
      )}
      {[...conversations.entries()].map(([sessionId, items]) => {
        const session = sessions.find(candidate => candidate.id === sessionId);
        const first = items[0]!;
        return (
          <div key={sessionId} className="timer-group" data-testid={`timer-group-chat-${sessionId}`}>
            <div className="grp owner">
              <AgentLogo proxy={(session?.proxy_plugin_id ?? session?.executor ?? null) as ProductExecutor | null}
                         fallback={first.agent_name ?? session?.agent_name ?? ''} size={16} />
              <span className="grp-name">{first.control_session_title ?? session?.name ?? t('timer.conversation.unknown')}</span>
              {first.workspace_name && <span className="n">{first.workspace_name}</span>}
            </div>
            {render(items)}
          </div>
        );
      })}
    </div>
  );
}

/** The sidebar's rows (mockup): the name with a quiet status dot, then the
 *  schedule in words and the next run ("Weekdays 09:00 · next Mon 09:00",
 *  "Sundays 20:00 · Paused"). Run now, Pause / Resume and Archive are in
 *  the row's right-click menu and the automation's tab. */
function AutomationRows({
  schedules,
  selectedId,
  onOpen,
  onChanged,
}: {
  schedules: Schedule[];
  selectedId: string | null;
  onOpen: (scheduleId: string) => void;
  onChanged: () => void;
}) {
  return (
    <div className="timer-list" data-testid="timer-list">
      {schedules.map(schedule => (
        <AutomationRow key={schedule.id} schedule={schedule} selected={selectedId === schedule.id}
                       onOpen={onOpen} onChanged={onChanged} />
      ))}
    </div>
  );
}

function AutomationRow({ schedule, selected, onOpen, onChanged }: {
  schedule: Schedule;
  selected: boolean;
  onOpen: (scheduleId: string) => void;
  onChanged: () => void;
}) {
  const t = useT();
  const openMenu = useContextMenu();
  const actions = useScheduleRowActions(schedule, onChanged);
  const live = schedule.status === 'active';
  const reasonKey = scheduleStatusReasonLabelKey(schedule.status_reason);
  const statusLabel = t(scheduleStatusLabelKey(schedule.status));
  const when = frequencySummary(schedule.trigger, t, { compact: true });
  const next = live
    ? t('schedule.words.next').replace('{time}', nextRunWords(schedule.next_run_at, t))
    : statusLabel;
  return (
    <div
      className={`arow timer-row${live ? '' : ' paused'}${selected ? ' on' : ''}`}
      data-testid={`timer-row-${schedule.id}`}
      role="button"
      tabIndex={0}
      aria-current={selected ? 'true' : undefined}
      onClick={() => onOpen(schedule.id)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen(schedule.id);
        }
      }}
      onContextMenu={event => openMenu(event, () => [
        { id: 'open', label: t('timer.action.open'), icon: CalendarClock, onSelect: () => onOpen(schedule.id) },
        { kind: 'separator', id: 'sep-1' },
        { id: 'run', label: t('timer.action.runNow'), icon: Play, disabled: actions.busy, onSelect: actions.runNow },
        live
          ? { id: 'pause', label: t('timer.action.pause'), icon: Pause, disabled: actions.busy, onSelect: actions.pause }
          : { id: 'resume', label: t('timer.action.resume'), icon: Play, disabled: actions.busy, onSelect: actions.resume },
        { kind: 'separator', id: 'sep-2' },
        { id: 'archive', label: t('timer.action.archive'), icon: Archive, danger: true, disabled: actions.busy, onSelect: actions.archive },
      ])}
    >
      <div className="arow-main">
        <div className="l1">
          <b className="timer-name">{schedule.name}</b>
          <span className={`st nolabel ${live ? 'done' : 'paused'}`} data-testid={`timer-status-${schedule.id}`}
                role="img" aria-label={statusLabel} title={reasonKey ? t(reasonKey) : statusLabel} />
        </div>
        <div className="l2" title={schedule.next_run_at ?? undefined}>{when} · {next}</div>
      </div>
    </div>
  );
}

/** Run now / pause / resume / archive (archive after a confirmation), each
 *  a pending schedule.* operation deduped on the entity key. */
function useScheduleRowActions(schedule: Schedule, onChanged: () => void) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const busy = usePendingOperations(scheduleEntityKey(schedule.id)).length > 0;
  const [runId, setRunId] = useState<string | undefined>();
  const run = useOperationRun(runId);
  useEffect(() => {
    if (run?.phase !== 'confirmed' && run?.phase !== 'failed' && run?.phase !== 'timed-out') return;
    setRunId(undefined);
    onChanged();
  }, [onChanged, run?.phase]);
  return {
    busy,
    runNow: () => setRunId(dispatch('schedule.runNow', { scheduleId: schedule.id }).id),
    pause: () => setRunId(dispatch('schedule.pause', { scheduleId: schedule.id, expectedRevision: schedule.revision }).id),
    resume: () => setRunId(dispatch('schedule.resume', { scheduleId: schedule.id, expectedRevision: schedule.revision }).id),
    archive: () => {
      void confirm({
        title: t('timer.archive.title'),
        message: t('timer.archive.message').replace('{name}', schedule.name),
        confirmLabel: t('timer.archive.confirm'),
        danger: true,
      }).then(accepted => {
        if (!accepted) return;
        setRunId(dispatch('schedule.archive', { scheduleId: schedule.id, expectedRevision: schedule.revision }).id);
      });
    },
  };
}

/** Panel 1 rows: the schedule's name, how often it runs and when next, its
 *  status, and pause/run/archive on hover (like conversation rows). */
function ScheduleList({
  schedules,
  selectedId,
  onOpen,
  onChanged,
}: {
  schedules: Schedule[];
  selectedId: string | null;
  onOpen: (scheduleId: string) => void;
  onChanged: () => void;
}) {
  const t = useT();
  return (
    <div className="timer-list" data-testid="timer-list">
      {schedules.map(schedule => {
        const reasonKey = scheduleStatusReasonLabelKey(schedule.status_reason);
        return (
          <div
            key={schedule.id}
            className={`rail-item timer-row${selectedId === schedule.id ? ' active' : ''}`}
            data-testid={`timer-row-${schedule.id}`}
            role="button"
            tabIndex={0}
            aria-current={selectedId === schedule.id ? 'true' : undefined}
            onClick={() => onOpen(schedule.id)}
            onKeyDown={event => {
              if (event.target !== event.currentTarget) return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onOpen(schedule.id);
              }
            }}
          >
            <div className="ri-body">
              <div className="ri-row1"><span className="ri-title timer-name">{schedule.name}</span></div>
              <div className="timer-row-sub">
                <span className="timer-trigger">{frequencySummary(schedule.trigger, t)}</span>
                <span className="timer-next" title={schedule.next_run_at ?? undefined}>
                  {formatNextRun(schedule.next_run_at, t)}
                </span>
              </div>
            </div>
            <span className={`timer-status is-${schedule.status}`} title={reasonKey ? t(reasonKey) : undefined}>
              {t(scheduleStatusLabelKey(schedule.status))}
            </span>
            <ScheduleRowActions schedule={schedule} onChanged={onChanged} />
          </div>
        );
      })}
    </div>
  );
}

/** Row actions: pause/resume · run now · archive (with confirmation). Icon +
 *  tooltip (title + aria-label); every dispatch is a pending schedule.*
 *  operation, so rapid re-clicks dedupe on the entity key. */
function ScheduleRowActions({
  schedule,
  onChanged,
}: {
  schedule: Schedule;
  onChanged: () => void;
}) {
  const t = useT();
  const { busy, runNow, pause, resume, archive } = useScheduleRowActions(schedule, onChanged);
  const archived = schedule.status === 'archived';
  const completed = schedule.status === 'completed';

  return (
    <span className="ri-acts timer-actions" onClick={event => event.stopPropagation()}>
      {!archived && !completed && (
        schedule.status === 'paused' ? (
          <button
            type="button"
            className="ri-act"
            data-testid={`timer-action-resume-${schedule.id}`}
            aria-label={t('timer.action.resume')}
            title={t('timer.action.resume')}
            disabled={busy}
            onClick={resume}
          >
            <Play size={ICON_SIZE_SMALL} aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            className="ri-act"
            data-testid={`timer-action-pause-${schedule.id}`}
            aria-label={t('timer.action.pause')}
            title={t('timer.action.pause')}
            disabled={busy}
            onClick={pause}
          >
            <Pause size={ICON_SIZE_SMALL} aria-hidden />
          </button>
        )
      )}
      {!archived && (
        <button
          type="button"
          className="ri-act"
          data-testid={`timer-action-run-${schedule.id}`}
          aria-label={t('timer.action.runNow')}
          title={t('timer.action.runNow')}
          disabled={busy}
          onClick={runNow}
        >
          <CirclePlay size={ICON_SIZE_SMALL} aria-hidden />
        </button>
      )}
      {!archived && (
        <button
          type="button"
          className="ri-act danger"
          data-testid={`timer-action-archive-${schedule.id}`}
          aria-label={t('timer.action.archive')}
          title={t('timer.action.archive')}
          disabled={busy}
          onClick={archive}
        >
          <Archive size={ICON_SIZE_SMALL} aria-hidden />
        </button>
      )}
    </span>
  );
}
