import { useContext, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, CalendarClock, History, Play, Plus } from 'lucide-react';
import { isListed, type Schedule, type ScheduleMisfirePolicy, type ScheduleRun, type ScheduleStatus, type Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { markScheduleDeleting, unmarkScheduleDeleting, useScheduleDetail, useScheduleList } from '../controllers/use-schedules.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { scheduleEntityKey } from '../operations/schedule.js';
import { useOperationDispatch, usePendingOperations } from '../operations/use-operations.js';
import {
  dayMonthWords,
  frequencySummary,
  misfirePolicyLabelKey,
  nextRunIn,
  nextRunLong,
  nextRunWords,
  runDurationLabel,
  runOutcomeWords,
  runStatusLabelKey,
  runTimeWords,
  scheduleStatusLabelKey,
  scheduleStatusReasonLabelKey,
  validateScheduleDraft,
} from '../presentation/schedule.js';
import { EditAutomationDialog, FrequencyEditor, draftTrigger, emptyScheduleDraft, type ScheduleDraft } from '../views/ScheduleDetail.js';
import { ScheduleForkTranscript } from '../views/ScheduleForkTranscript.js';
import { sessionLogo } from '../botsv8/BotsSidebar.js';
import {
  automationCreator,
  automationTarget,
  automationsApi,
  systemTimeZone,
  type AutomationTarget,
} from './automations-adapter.js';
import { TimeZoneSelect } from './TimeZoneSelect.js';
import { Alert, Button, ContentHead, ContentTabs, Count, Dialog, EmptyState, Field, Input, ListPage, PageBody, Radio, Row, Section, Segmented, Select, SideRow, SideSection, Status, TextArea, useListPage, useMenuButton, tipIfCut, useRowMenu, type ListPageFrame, type MenuEntry, type StatusState } from '../ui/index.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { useKeptState } from '../workbench/kept-state.js';
import type { PagePlace } from '../workbench/page-slots.js';

const ALL_STATUSES: ScheduleStatus[] = ['active', 'paused', 'completed', 'archived'];
type TargetFilter = 'all' | 'bot' | 'session';
/** Runs shown before "All runs". */
const RECENT_RUNS = 6;

/** Where the automation pages send the owner (wired by the App). */
export interface AutomationLinks {
  /** A run's turn: the bot turn or the Session turn (View 2). */
  openRun: (sessionId: string, runId: string) => void;
  /** The target in Bots & Sessions: the bot page or the Session. */
  openTarget: (target: AutomationTarget) => void;
}

const SCHEDULE: Record<ScheduleStatus, StatusState> = { active: 'ready', paused: 'paused', completed: 'done', archived: 'off' };

function runState(run: ScheduleRun): StatusState {
  if (run.status === 'succeeded') return 'done';
  if (run.status === 'failed' || run.status === 'interrupted' || run.status === 'unknown') return 'failed';
  if (run.status === 'waiting_interaction') return 'needs';
  if (run.status === 'running' || run.status === 'starting') return 'running';
  return 'stopped';
}

function TargetFace({ target, size = 20 }: { target: AutomationTarget; size?: number }) {
  if (target.kind === 'bot') return <BotAvatar bot={target.bot} size={size} />;
  const proxy = target.session ? sessionLogo(target.session) : null;
  return <AgentLogo proxy={proxy} size={size} />;
}

function targetName(schedule: Schedule, target: AutomationTarget, t: ReturnType<typeof useT>): string {
  if (target.kind === 'bot') return target.bot.name;
  // A Session the list hasn't loaded still has the name the Host sends along.
  return target.session?.name ?? schedule.control_session_title ?? t('auto8.target.unknownSession');
}

/** Why it is paused or stopped, where the Host says so. */
function reasonWords(schedule: Schedule, t: ReturnType<typeof useT>): string | null {
  const key = schedule.status === 'active' ? null : scheduleStatusReasonLabelKey(schedule.status_reason);
  return key ? t(key) : null;
}

const menuLabel = (schedule: Schedule, t: ReturnType<typeof useT>) => t('auto8.menu.label').replace('{name}', schedule.name);

/** What couldn't be loaded, and Retry. */
function LoadError({ message, busy, testId, onRetry }: { message: string; busy?: boolean; testId?: string; onRetry: () => void }) {
  const t = useT();
  return (
    <Alert small tone="danger" data-testid={testId} action={<Button size="sm" disabled={busy} onClick={onRetry}>{t('timer.retry')}</Button>}>{message}</Alert>
  );
}

/**
 * The menu of an automation, under its name on its page and on its row
 * (right-click, ⇧F10): Run now, Pause/Resume, Edit…, Open target, Archive,
 * Delete… (C6). Delete is its own permanent call, never Archive: the row
 * leaves the list only after the adapter confirms. Where the Host has no
 * delete call, the item stays visible but disabled, with the reason.
 */
function useAutomationMenu(links: AutomationLinks, onEdit: (schedule: Schedule) => void, onDeleted: (scheduleId: string) => void) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const pending = usePendingOperations();
  const api = automationsApi();
  return (schedule: Schedule, target: AutomationTarget): MenuEntry[] => {
    const busy = pending.some(run => run.entityKey === scheduleEntityKey(schedule.id));
    const archived = schedule.status === 'archived';
    const done = archived || schedule.status === 'completed';
    const archive = () => {
      void confirm({
        title: t('timer.archive.title'),
        message: t('timer.archive.message').replace('{name}', schedule.name),
        confirmLabel: t('timer.archive.confirm'),
        danger: true,
      }).then(accepted => {
        if (accepted) dispatch('schedule.archive', { scheduleId: schedule.id, expectedRevision: schedule.revision });
      });
    };
    const remove = () => {
      void confirm({
        title: t('auto8.delete.title'),
        message: t('auto8.delete.message').replace('{name}', schedule.name),
        confirmLabel: t('auto8.delete.confirm'),
        danger: true,
      }).then(async accepted => {
        if (!accepted) return;
        markScheduleDeleting(schedule.id);
        try {
          await api.remove(schedule.id, schedule.revision);
          onDeleted(schedule.id);
          toast({ kind: 'success', message: t('auto8.delete.done').replace('{name}', schedule.name) });
        } catch (failure) {
          unmarkScheduleDeleting(schedule.id);
          toast({ kind: 'error', title: t('auto8.delete.failed'), message: failure instanceof Error ? failure.message : String(failure) });
        }
      });
    };
    return [
      ...(!archived ? [{ id: 'run', label: t('timer.action.runNow'), disabled: busy, onSelect: () => { dispatch('schedule.runNow', { scheduleId: schedule.id }); } }] : []),
      ...(!done ? [{
        id: 'toggle',
        label: t(schedule.status === 'paused' ? 'timer.action.resume' : 'timer.action.pause'),
        disabled: busy,
        onSelect: () => {
          dispatch(schedule.status === 'paused' ? 'schedule.resume' : 'schedule.pause', { scheduleId: schedule.id, expectedRevision: schedule.revision });
        },
      }] : []),
      ...(!done ? [{ id: 'edit', label: t('auto8.menu.edit'), onSelect: () => onEdit(schedule) }] : []),
      { id: 'target', label: t(target.kind === 'bot' ? 'im.openInBot' : 'auto8.menu.openTarget'), onSelect: () => links.openTarget(target) },
      { kind: 'separator' as const, id: 'sep' },
      ...(!archived ? [{ id: 'archive', label: t('timer.action.archive'), disabled: busy, onSelect: archive }] : []),
      api.capabilities.delete
        ? { id: 'delete', label: t('auto8.menu.delete'), danger: true, onSelect: remove }
        : { id: 'delete', label: t('auto8.menu.delete'), disabled: true, hint: t('auto8.unavailable.short'), tip: t('auto8.delete.unavailable'), onSelect: () => undefined },
    ];
  };
}

function AutomationRow({ schedule, target, selected, menu, onSelect }: {
  schedule: Schedule;
  target: AutomationTarget;
  selected: boolean;
  menu: ReturnType<ReturnType<typeof useRowMenu>>;
  onSelect: () => void;
}) {
  const t = useT();
  const due = schedule.status === 'active' ? schedule.next_run_at : null;
  const about = `${frequencySummary(schedule.trigger, t, { compact: true })} · ${targetName(schedule, target, t)}`;
  return (
    <SideRow icon={<TargetFace target={target} size={16} />} name={schedule.name} more={due ? `${about} · ${t('auto8.nextRun')} ${nextRunWords(due, t)}` : about}
             current={selected} end={nextRunIn(due, t)} data-testid={`auto8-row-${schedule.id}`} {...menu} onClick={onSelect} />
  );
}

export type AutomationTab = 'overview' | 'runs';

/**
 * One automation, under the same header as a conversation: whom it sends to,
 * its name with its menu, its state, and Run now. "Overview" says when it runs,
 * how the last run ended, where it sends and what; "Runs" has every run.
 */
function AutomationDetail({ scheduleId, tab, onTab, back, bots, sessions, links, onEdit, onDeleted }: {
  scheduleId: string;
  tab: AutomationTab;
  onTab: (tab: AutomationTab) => void;
  back: ListPageFrame['back'];
  bots: readonly BotView[];
  sessions: readonly Session[];
  links: AutomationLinks;
  onEdit: (schedule: Schedule) => void;
  onDeleted: (scheduleId: string) => void;
}) {
  const t = useT();
  const detail = useScheduleDetail(scheduleId);
  const dispatch = useOperationDispatch();
  const menuFor = useAutomationMenu(links, onEdit, onDeleted);
  const busy = usePendingOperations(scheduleEntityKey(scheduleId)).length > 0;
  const [allRuns, setAllRuns] = useState(false);
  /** A run that worked in a copy of its session is read here: the copy is in no list. */
  const [forkRun, setForkRun] = useState<ScheduleRun | null>(null);
  const schedule = detail.schedule;
  const menu = useMenuButton(() => (schedule ? menuFor(schedule, automationTarget(schedule, bots, sessions)) : []), schedule ? { label: menuLabel(schedule, t) } : {});
  if (!schedule) {
    return (
      <div className="page-entry" data-testid="auto8-detail">
        {back && <ContentHead back={back} title={t('auto8.title')} />}
        <PageBody>
          {detail.error
            ? <LoadError message={detail.error} busy={detail.loading} testId="auto8-detail-error" onRetry={() => { void detail.refresh(); void detail.runs.refresh(); }} />
            : <Row label={<Status state="busy">{t('timer.loading')}</Status>} />}
        </PageBody>
      </div>
    );
  }
  const target = automationTarget(schedule, bots, sessions);
  const reason = reasonWords(schedule, t);
  const day = dayMonthWords(schedule.created_at, t);
  const creator = automationCreator(schedule, bots, sessions);
  if (forkRun?.target_session_id) {
    const plugin = forkRun.resolved_config?.proxy;
    const control = sessions.find(session => session.id === schedule.control_session_id);
    return (
      <ScheduleForkTranscript sessionId={forkRun.target_session_id} runId={forkRun.id} scheduleId={schedule.id} scheduleName={schedule.name}
                              executor={typeof plugin === 'string' && plugin ? plugin : control?.proxy_plugin_id ?? control?.executor ?? 'claude'}
                              agentName={schedule.agent_name}
                              onBack={() => setForkRun(null)} />
    );
  }
  const openRun = (run: ScheduleRun) => { if (run.execution_mode === 'fork') setForkRun(run); else links.openRun(run.target_session_id!, run.id); };
  const last = detail.runs.runs[0];
  const runs = allRuns ? detail.runs.runs : detail.runs.runs.slice(0, RECENT_RUNS);
  const more = allRuns ? detail.runs.nextCursor !== null : detail.runs.runs.length > RECENT_RUNS || detail.runs.nextCursor !== null;
  const outcome = (run: ScheduleRun) => [runOutcomeWords(run, t), runDurationLabel(run), run.trigger_kind === 'manual' ? t('automation.runs.manual') : null].filter(Boolean).join(' · ');
  return (
    <div className="page-entry" data-testid="auto8-detail">
      <ContentHead
        back={back}
        mark={<TargetFace target={target} />}
        title={schedule.name}
        menu={menu}
        titleTestId="auto8-title-menu"
        actions={schedule.status !== 'archived' && (
          <Button size="sm" icon={<Play />} className="is-in-menu" data-testid="auto8-run-now" disabled={busy} {...tipIfCut()}
                  onClick={() => { dispatch('schedule.runNow', { scheduleId: schedule.id }); }}>
            {t('timer.action.runNow')}
          </Button>
        )}
      >
        <Status state={SCHEDULE[schedule.status]} as="chip">{t(scheduleStatusLabelKey(schedule.status))}</Status>
        <span className="content-head-about">{frequencySummary(schedule.trigger, t)}</span>
      </ContentHead>
      <ContentTabs label={menuLabel(schedule, t)} active={tab} onSelect={onTab} items={[
        { key: 'overview', label: t('auto8.tab.overview'), icon: CalendarClock, testId: 'auto8-tab-overview' },
        { key: 'runs', label: t('auto8.tab.runs'), icon: History, needs: detail.runs.runs.filter(run => runState(run) === 'needs').length, testId: 'auto8-tab-runs' },
      ]} />
      <PageBody key={tab} label={schedule.name}>
        {tab === 'overview' ? (
          <>
            <Section title={t('auto8.when')} data-testid="auto8-when">
              <Row label={frequencySummary(schedule.trigger, t)} help={`${t('auto8.timeZone')} ${schedule.timezone} · ${t(misfirePolicyLabelKey(schedule.misfire_policy))}`} />
              {schedule.status === 'active' && <Row label={t('auto8.nextRun')} inline control={<span className="ui-row-value">{nextRunLong(schedule.next_run_at, t)}</span>} />}
              {reason && <Row label={t(scheduleStatusLabelKey(schedule.status))} help={reason} data-testid="auto8-reason" />}
              {last && (
                <Row label={t('auto8.lastRun')} help={[runTimeWords(last.scheduled_for, t), outcome(last)].filter(Boolean).join(' · ')} data-testid="auto8-last-run"
                     control={<><Status state={runState(last)}>{t(runStatusLabelKey(last.status))}</Status><Button size="sm" onClick={() => onTab('runs')}>{t('auto8.tab.runs')}</Button></>} />
              )}
            </Section>
            <Section title={t(target.kind === 'bot' ? 'auto8.target.bot' : 'auto8.target.session')} data-testid="auto8-target">
              <Row leading={<TargetFace target={target} />} label={targetName(schedule, target, t)} help={t(target.kind !== 'bot' ? 'auto8.target.sessionLine' : schedule.isolated_session ? 'auto8.target.botApart' : 'auto8.target.botLine')}
                   control={<Button size="sm" icon={<ArrowUpRight />} data-testid="auto8-open-target" onClick={() => links.openTarget(target)}>{t(target.kind === 'bot' ? 'im.openInBot' : 'auto8.openTarget')}</Button>} />
            </Section>
            {/* Who, only where the Host names the one who made it: its target isn't always. */}
            <Section title={t('auto8.prompt')} data-testid="auto8-prompt" foot={(
              <span data-testid="auto8-created">
                {creator ? t('auto8.createdBy').replace('{name}', creator).replace('{day}', day) : t('auto8.created').replace('{day}', day)}
              </span>
            )}>
              <p className="auto-prompt">{schedule.prompt}</p>
            </Section>
          </>
        ) : (
          <Section title={t('auto8.recentRuns')} data-testid="auto8-runs">
            {detail.runs.error && <LoadError message={detail.runs.error} testId="auto8-runs-error" onRetry={() => { void detail.runs.refresh(); }} />}
            {runs.length === 0 && !detail.runs.error && (
              <Row label={<span className="ui-row-help">{detail.runs.loading ? t('timer.loading')
                : schedule.status === 'active' && schedule.next_run_at
                  ? t('automation.runs.none').replace('{time}', nextRunLong(schedule.next_run_at, t, Date.now(), { inSentence: true }))
                  : t('auto8.noRuns')}</span>} />
            )}
            {runs.map(run => (
              <Row
                key={run.id}
                data-testid={`auto8-run-${run.id}`}
                label={runTimeWords(run.scheduled_for, t)}
                help={outcome(run) || undefined}
                control={(
                  <>
                    <Status state={runState(run)}>{t(runStatusLabelKey(run.status))}</Status>
                    {run.target_session_id && (
                      <Button size="sm" icon={<ArrowUpRight />} data-testid={`auto8-open-run-${run.id}`} onClick={() => openRun(run)}>{t('auto8.openRun')}</Button>
                    )}
                  </>
                )}
              />
            ))}
            {more && (
              <div className="ui-section-acts">
                <Button size="sm" data-testid="auto8-more-runs" disabled={detail.runs.loadingMore}
                        onClick={() => { if (allRuns) void detail.runs.loadMore(); else setAllRuns(true); }}>
                  {t(allRuns ? 'timer.loadMore' : 'automation.runs.all')}
                </Button>
              </div>
            )}
          </Section>
        )}
      </PageBody>
    </div>
  );
}

/**
 * New automation (Q9): frequency (the 0.7.7 trigger form,
 * never raw cron), time zone (C5), the misfire choice, the target (a Bot
 * or a Session; fixed when opened from a session) and the prompt.
 */
export function NewAutomationDialog({ bots, sessions, fixedSession, onClose, onCreated }: {
  bots: readonly BotView[];
  sessions: readonly Session[];
  /** Opened from a Session's title ▾ "Schedule…" (Q9): the target is that Session. */
  fixedSession?: Session | null;
  onClose: () => void;
  /** After the adapter has created it (the list refreshes and selects it). */
  onCreated?: (schedule: Schedule) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<ScheduleDraft>(() => ({ ...emptyScheduleDraft(), repeat: 'custom', misfirePolicy: 'run_once' }));
  const [zone, setZone] = useState(systemTimeZone);
  const [kind, setKind] = useState<'bot' | 'session'>(fixedSession ? 'session' : 'bot');
  const [botId, setBotId] = useState(bots[0]?.id ?? '');
  const sessionChoices = sessions.filter(session => isListed(session) && !bots.some(bot => bot.sessionId === session.id));
  const [sessionId, setSessionId] = useState(fixedSession?.id ?? sessionChoices[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [changed, setChanged] = useState(false);
  const inFront = useContext(TabInFrontContext);
  const patch = (partial: Partial<ScheduleDraft>) => { setDraft(previous => ({ ...previous, ...partial })); setChanged(true); setError(null); };

  const save = async () => {
    const trigger = draftTrigger(draft);
    if (!trigger) { setError(t('schedule.form.error.onceInvalid')); return; }
    const invalid = validateScheduleDraft({ name: draft.name, prompt: draft.prompt, trigger });
    if (invalid) { setError(t(invalid)); return; }
    const toBot = !fixedSession && kind === 'bot';
    const targetBot = toBot ? bots.find(candidate => candidate.id === botId) ?? null : null;
    if (toBot && !targetBot?.sessionId) { setError(t('auto8.new.noBotConversation')); return; }
    if (!toBot && !sessionId) { setError(t('auto8.new.noSession')); return; }
    const target = targetBot
      ? { kind: 'bot' as const, botId: targetBot.id, sessionId: targetBot.sessionId! }
      : { kind: 'session' as const, sessionId };
    setSaving(true);
    try {
      const created = await automationsApi().create({ name: draft.name.trim(), prompt: draft.prompt, trigger, timezone: zone, misfirePolicy: draft.misfirePolicy, target });
      onCreated?.(created);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <HoldTab />
      <Dialog
        open={inFront}
        title={fixedSession ? t('auto8.new.forSession').replace('{session}', fixedSession.name ?? t('coding.session.untitled')) : t('auto8.new.title')}
        unsaved={changed}
        busy={saving}
        error={error}
        errorTestId="auto8-new-error"
        onClose={onClose}
        onSubmit={() => void save()}
        data-testid="auto8-new"
        footer={(
          <>
            <Button onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" type="submit" data-testid="auto8-new-save" busy={saving}>{t('schedule.form.save')}</Button>
          </>
        )}
      >
        <Field label={t('schedule.form.name')}>
          <Input data-testid="auto8-new-name" value={draft.name}
                 placeholder={t('auto8.new.namePlaceholder')} onChange={event => patch({ name: event.target.value })} />
        </Field>
        <FrequencyEditor draft={draft} readOnly={false} onChange={patch} />
        <Field label={t('auto8.timeZone')}><TimeZoneSelect value={zone} onChange={setZone} /></Field>
        <Field group label={t('auto8.new.missed')}>
          {(['skip', 'run_once'] as ScheduleMisfirePolicy[]).map(policy => (
            <Radio key={policy} name="auto8-misfire" checked={draft.misfirePolicy === policy} onCheckedChange={() => patch({ misfirePolicy: policy })}>
              {t(misfirePolicyLabelKey(policy))}
            </Radio>
          ))}
        </Field>
        <Field group label={t('auto8.new.target')} help={t(fixedSession ? 'auto8.new.noteSession' : 'auto8.new.note')}>
          {fixedSession ? (
            <span className="auto-fixed" data-testid="auto8-new-fixed"><AgentLogo proxy={sessionLogo(fixedSession)} size={20} />{fixedSession.name}</span>
          ) : (
            <>
              <Segmented<'bot' | 'session'> label={t('auto8.new.target')} value={kind} testIdPrefix="auto8-new-target" onValueChange={setKind}
                                            options={[{ value: 'bot', label: t('auto8.filter.bot') }, { value: 'session', label: t('auto8.filter.session') }]} />
              {kind === 'bot' ? (
                <Select aria-label={t('auto8.filter.bot')} data-testid="auto8-new-bot" value={botId} onValueChange={setBotId}
                        options={bots.map(bot => ({ value: bot.id, label: bot.name }))} />
              ) : (
                <Select aria-label={t('auto8.filter.session')} data-testid="auto8-new-session" value={sessionId} onValueChange={setSessionId}
                        options={sessionChoices.map(session => ({ value: session.id, label: session.name ?? t('coding.session.untitled') }))} />
              )}
            </>
          )}
        </Field>
        <Field label={t('schedule.form.prompt')}>
          <TextArea rows={4} data-testid="auto8-new-prompt" value={draft.prompt} onChange={event => patch({ prompt: event.target.value })} />
        </Field>
      </Dialog>
    </>
  );
}

/** The automation as the Host has it now, so that a save after somebody else's
 *  goes through. */
function EditAutomation({ schedule, sessions, onClose, onOpenConversation }: {
  schedule: Schedule;
  sessions: readonly Session[];
  onClose: () => void;
  onOpenConversation: (sessionId: string) => void;
}) {
  const detail = useScheduleDetail(schedule.id);
  const now = detail.schedule ?? schedule;
  return (
    <EditAutomationDialog
      schedule={now}
      controlSession={sessions.find(session => session.id === now.control_session_id) ?? null}
      onOpenConversation={onOpenConversation}
      onReload={() => void detail.refresh()}
      onClose={onClose}
    />
  );
}

function useAutomationList() {
  return useScheduleList(ALL_STATUSES);
}

/** Why "+" is off, over the list. */
function CreateGateNote({ id }: { id: string }) {
  const t = useT();
  if (automationsApi().capabilities.create) return null;
  return <Alert small tone="neutral" id={id} data-testid="auto8-create-gated">{t('auto8.new.unavailable')}</Alert>;
}

/**
 * Automations, in Settings and as the rail's page (v0.8.4): the list of every
 * bot's and session's, grouped by status (Completed and Archived folded) under
 * the filter by target, and the page of the one that is open. **New** targets a
 * Bot or a Session (Q9). On the rail's page what is open is the page's place
 * (`place`).
 */
export function AutomationsSettingsPage({ bots, sessions, links, place, onSchedules }: {
  bots: readonly BotView[];
  sessions: readonly Session[];
  links: AutomationLinks;
  place?: PagePlace;
  /** The listed automations: their names title their places. */
  onSchedules?: (schedules: readonly Schedule[]) => void;
}) {
  const t = useT();
  const list = useAutomationList();
  const [filter, setFilter] = useState<TargetFilter>('all');
  const [kept, setKept] = useKeptState<string | null>('automations', null);
  const selected = place ? place.id : kept;
  const setSelected = (id: string | null, name?: string) => { if (place) place.show(id, name); else setKept(id); };
  const [part, setPart] = useKeptState<{ of: string | null; tab: AutomationTab }>('automations:tab', { of: null, tab: 'overview' });
  const onSchedulesRef = useRef(onSchedules);
  onSchedulesRef.current = onSchedules;
  useEffect(() => { onSchedulesRef.current?.(list.schedules); }, [list.schedules]);
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [open, setOpen] = useState<Record<ScheduleStatus, boolean>>({ active: true, paused: true, completed: false, archived: false });
  const [sheet, setSheet] = useState<{ kind: 'new' } | { kind: 'edit'; schedule: Schedule } | null>(null);
  const canCreate = automationsApi().capabilities.create;
  const all = list.schedules
    .filter(schedule => !deletedIds.has(schedule.id))
    .map(schedule => ({ schedule, target: automationTarget(schedule, bots, sessions) }));
  const rows = all.filter(row => filter === 'all' || row.target.kind === filter);
  // A link may lead to one the list hasn't loaded, or filters out.
  const picked = selected !== null && !deletedIds.has(selected) && (!!place || rows.some(row => row.schedule.id === selected));
  const frame = useListPage(picked, () => setSelected(null));
  const current = picked ? selected
    : frame.narrow ? null
      : rows.find(row => row.schedule.status === 'active')?.schedule.id ?? rows[0]?.schedule.id ?? null;
  const empty = !list.loading && !list.error && all.length === 0;
  const openSession = (sessionId: string) => {
    const target = automationTarget({ control_session_id: sessionId } as Schedule, bots, sessions);
    links.openTarget(target);
  };
  const deleted = (scheduleId: string) => {
    setDeletedIds(previous => new Set(previous).add(scheduleId));
    const remaining = rows.filter(row => row.schedule.id !== scheduleId);
    if (selected === scheduleId || current === scheduleId) {
      const next = remaining.find(row => row.schedule.status === 'active')?.schedule.id ?? remaining[0]?.schedule.id ?? null;
      setSelected(next);
    }
    void list.refresh().finally(() => {
      unmarkScheduleDeleting(scheduleId);
    });
  };
  const created = (schedule: Schedule) => {
    setSelected(schedule.id, schedule.name);
    void list.refresh();
  };
  const edit = (schedule: Schedule) => setSheet({ kind: 'edit', schedule });
  const rowMenu = useRowMenu();
  const menuFor = useAutomationMenu(links, edit, deleted);

  const none = empty && (
    <EmptyState
      data-testid="auto8-empty"
      icon={<CalendarClock />}
      title={t('auto8.v082.empty.title')}
      description={t(canCreate ? 'auto8.v082.empty.body' : 'auto8.v082.empty.bodyNoCreate')}
      action={canCreate && (
        <Button variant="primary" icon={<Plus />} data-testid="auto8-empty-new" onClick={() => setSheet({ kind: 'new' })}>{t('auto8.new.title')}</Button>
      )}
    />
  );
  const listColumn = (
    <>
      <CreateGateNote id="auto8-new-button-why" />
      {frame.narrow && none}
      {list.loading && list.schedules.length === 0 && <p className="side-note">{t('timer.loading')}</p>}
      {list.error && <LoadError message={list.error} onRetry={() => { void list.refresh(); }} />}
      {!list.loading && !list.error && all.length > 0 && rows.length === 0 && (
        <p className="side-note" data-testid="auto8-no-match">{t('auto8.v082.noMatch')}</p>
      )}
      {ALL_STATUSES.map(status => {
        const group = rows.filter(row => row.schedule.status === status);
        return group.length > 0 && (
          <SideSection key={status} id={`auto8-${status}`} label={t(scheduleStatusLabelKey(status))} data-testid={`auto8-group-${status}`} count={<Count n={group.length} kind="bare" />}
                       open={open[status]} onToggle={() => setOpen(previous => ({ ...previous, [status]: !previous[status] }))}>
            {open[status] && group.map(row => (
              <AutomationRow key={row.schedule.id} schedule={row.schedule} target={row.target}
                             menu={rowMenu(menuLabel(row.schedule, t), menuFor(row.schedule, row.target))}
                             selected={row.schedule.id === current} onSelect={() => setSelected(row.schedule.id, row.schedule.name)} />
            ))}
          </SideSection>
        );
      })}
      {list.nextCursor && <SideRow quiet name={t('timer.loadMore')} data-testid="auto8-load-more" aria-disabled={list.loadingMore} onClick={() => { if (!list.loadingMore) void list.loadMore(); }} />}
    </>
  );

  return (
    <>
      <ListPage
        frame={frame}
        testId="auto8-settings"
        title={t('auto8.title')}
        add={{
          name: t('auto8.new.title'), testId: 'auto8-new-button', onClick: () => setSheet({ kind: 'new' }),
          off: canCreate ? null : { reason: t('auto8.new.unavailable'), describedBy: 'auto8-new-button-why' },
        }}
        head={!empty && (
          <Segmented<TargetFilter>
            size="sm"
            label={t('auto8.v082.filterLabel')}
            value={filter}
            onValueChange={setFilter}
            testIdPrefix="auto8-filter"
            options={(['all', 'bot', 'session'] as TargetFilter[]).map(key => ({ value: key, label: t(`auto8.filter.${key}`) }))}
          />
        )}
        listLabel={t('auto8.title')}
        list={listColumn}
      >
        {none || (current
          ? <AutomationDetail key={current} scheduleId={current} tab={part.of === current ? part.tab : 'overview'} onTab={tab => setPart({ of: current, tab })} back={frame.back}
                              bots={bots} sessions={sessions} links={links} onEdit={edit} onDeleted={deleted} />
          : <EmptyState kind={rows.length === 0 && all.length > 0 ? 'no-results' : 'empty'} icon={<CalendarClock />}
                        title={t('auto8.v082.pick.title')} description={t('auto8.pick')} />)}
      </ListPage>
      {sheet?.kind === 'new' && <NewAutomationDialog bots={bots} sessions={sessions} onClose={() => setSheet(null)} onCreated={created} />}
      {sheet?.kind === 'edit' && (
        <EditAutomation schedule={sheet.schedule} sessions={sessions} onClose={() => setSheet(null)} onOpenConversation={openSession} />
      )}
    </>
  );
}
