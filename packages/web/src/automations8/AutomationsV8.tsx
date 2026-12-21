import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowUpRight, CalendarClock, ChevronDown, ChevronRight, Info, MoreHorizontal, Play, Plus, X,
} from 'lucide-react';
import type { Schedule, ScheduleMisfirePolicy, ScheduleRun, ScheduleStatus, Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { markScheduleDeleting, unmarkScheduleDeleting, useScheduleDetail, useScheduleList } from '../controllers/use-schedules.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch } from '../operations/use-operations.js';
import {
  frequencySummary,
  misfirePolicyLabelKey,
  nextRunLong,
  nextRunWords,
  runDurationLabel,
  runStatusLabelKey,
  runTimeWords,
  scheduleStatusLabelKey,
  validateScheduleDraft,
} from '../presentation/schedule.js';
import { DefinitionForm, FrequencyEditor, draftTrigger, emptyScheduleDraft, type ScheduleDraft } from '../views/ScheduleDetail.js';
import { sessionLogo } from '../botsv8/BotsSidebar.js';
import {
  automationTarget,
  automationsApi,
  botAutomations,
  systemTimeZone,
  type AutomationTarget,
} from './automations-adapter.js';
import { TimeZoneSelect } from './TimeZoneSelect.js';
import { ListDetailHeaderActions } from './settings-frame.js';
import {
  Button, Card, Chip, EmptyState, IconButton, ListDetail, ListRow, Row, Section, Segmented, StatusDot, type Tone,
} from '../ui/index.js';
import '../styles/automations-v08.css';

const ALL_STATUSES: ScheduleStatus[] = ['active', 'paused', 'completed', 'archived'];
type TargetFilter = 'all' | 'bot' | 'session';

/** Where the automation pages send the owner (wired by the App). */
export interface AutomationLinks {
  /** A run's turn: the bot turn or the Session turn (View 2). */
  openRun: (sessionId: string, runId: string) => void;
  /** The target in Bots & Sessions: the bot page or the Session. */
  openTarget: (target: AutomationTarget) => void;
}

function statusTone(status: ScheduleStatus): string {
  return status === 'active' ? 'running' : status === 'paused' ? 'paused' : status === 'completed' ? 'done' : 'stopped';
}

function runTone(run: ScheduleRun): string {
  if (run.status === 'succeeded') return 'done';
  if (run.status === 'failed' || run.status === 'interrupted' || run.status === 'unknown') return 'failed';
  if (run.status === 'running' || run.status === 'starting' || run.status === 'waiting_interaction') return 'running';
  return 'paused';
}

function TargetFace({ target, size = 22 }: { target: AutomationTarget; size?: number }) {
  if (target.kind === 'bot') return <BotAvatar bot={target.bot} size={size} />;
  const proxy = target.session ? sessionLogo(target.session) : null;
  return <AgentLogo proxy={proxy} size={size} className="a8-logo" />;
}

function targetName(target: AutomationTarget, t: ReturnType<typeof useT>): string {
  if (target.kind === 'bot') return target.bot.name;
  return target.session?.name ?? t('auto8.target.unknownSession');
}

/**
 * The ⋯ / title ▾ menu: Run now, Pause/Resume, Edit…, Open target, Archive,
 * Delete… (C6). Delete is its own permanent call, never Archive: the row
 * leaves the list only after the adapter confirms. Where the Host has no
 * delete call, the item stays visible but disabled, with the reason.
 */
function useAutomationMenu(links: AutomationLinks, onEdit: (schedule: Schedule) => void, onDeleted: (scheduleId: string) => void) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const api = automationsApi();
  return (schedule: Schedule, target: AutomationTarget): ContextMenuEntry[] => {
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
      ...(!archived ? [{ id: 'run', label: t('timer.action.runNow'), onSelect: () => { dispatch('schedule.runNow', { scheduleId: schedule.id }); } }] : []),
      ...(!done ? [{
        id: 'toggle',
        label: t(schedule.status === 'paused' ? 'timer.action.resume' : 'timer.action.pause'),
        onSelect: () => {
          dispatch(schedule.status === 'paused' ? 'schedule.resume' : 'schedule.pause', { scheduleId: schedule.id, expectedRevision: schedule.revision });
        },
      }] : []),
      ...(!done ? [{ id: 'edit', label: t('auto8.menu.edit'), onSelect: () => onEdit(schedule) }] : []),
      { id: 'target', label: t('auto8.menu.openTarget'), onSelect: () => links.openTarget(target) },
      { kind: 'separator' as const, id: 'sep' },
      ...(!archived ? [{ id: 'archive', label: t('timer.action.archive'), onSelect: archive }] : []),
      api.capabilities.delete
        ? { id: 'delete', label: t('auto8.menu.delete'), danger: true, onSelect: remove }
        : { id: 'delete', label: t('auto8.menu.delete'), disabled: true, hint: t('auto8.unavailable.short'), title: t('auto8.delete.unavailable'), onSelect: () => undefined },
    ];
  };
}

function AutomationRow({ schedule, target, selected, showTarget, onSelect }: {
  schedule: Schedule;
  target: AutomationTarget;
  selected: boolean;
  showTarget: boolean;
  onSelect: () => void;
}) {
  const t = useT();
  const when = frequencySummary(schedule.trigger, t, { compact: true });
  const next = schedule.status === 'active' ? nextRunWords(schedule.next_run_at, t) : '—';
  return (
    <ListRow
      compact
      className="a8-row"
      selected={selected}
      data-testid={`auto8-row-${schedule.id}`}
      leading={<TargetFace target={target} size={24} />}
      title={schedule.name}
      subtitle={[when, showTarget ? targetName(target, t) : null].filter(Boolean).join(' · ')}
      trailing={<span className="a8-row-next">{next}</span>}
      onClick={onSelect}
    />
  );
}

function StatusGroup({ status, count, open, onToggle, children }: {
  status: ScheduleStatus;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <section className="a8-group" data-testid={`auto8-group-${status}`}>
      <button type="button" className="a8-group-hd" aria-expanded={open} onClick={onToggle}>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        <span>{t(scheduleStatusLabelKey(status))}</span>
        <span className="a8-n">{count}</span>
      </button>
      {open && children}
    </section>
  );
}

const STATUS_TONE: Record<ScheduleStatus, Tone> = { active: 'success', paused: 'warning', completed: 'neutral', archived: 'neutral' };

function runChipTone(run: ScheduleRun): Tone {
  const tone = runTone(run);
  return tone === 'done' ? 'success' : tone === 'failed' ? 'danger' : tone === 'running' ? 'accent' : 'neutral';
}

/**
 * One automation in the detail well (settings-shell.html List-detail, mock
 * 5): name, status, Run now and the ⋯ menu on one line, then When and
 * Target side by side, the Prompt and Recent runs. One card level only.
 */
function AutomationDetail({ scheduleId, bots, sessions, links, onEdit, onDeleted }: {
  scheduleId: string;
  bots: readonly BotView[];
  sessions: readonly Session[];
  links: AutomationLinks;
  onEdit: (schedule: Schedule) => void;
  onDeleted: (scheduleId: string) => void;
}) {
  const t = useT();
  const detail = useScheduleDetail(scheduleId);
  const openMenu = useContextMenu();
  const dispatch = useOperationDispatch();
  const menuFor = useAutomationMenu(links, onEdit, onDeleted);
  const schedule = detail.schedule;
  if (!schedule) {
    return (
      <div className="a8-detail" data-testid="auto8-detail">
        <p className="a8-empty">{detail.error ?? t('timer.loading')}</p>
      </div>
    );
  }
  const target = automationTarget(schedule, bots, sessions);
  const runs = detail.runs.runs.slice(0, 6);
  return (
    <div className="a8-detail" data-testid="auto8-detail">
      <header className="a8-dh">
        <h2 className="a8-dh-title">{schedule.name}</h2>
        <Chip tone={STATUS_TONE[schedule.status]} dot>{t(scheduleStatusLabelKey(schedule.status))}</Chip>
        <span className="a8-dh-actions">
          {schedule.status !== 'archived' && (
            <Button size="sm" icon={<Play />} data-testid="auto8-run-now"
                    onClick={() => { dispatch('schedule.runNow', { scheduleId: schedule.id }); }}>
              {t('timer.action.runNow')}
            </Button>
          )}
          {/* The actions menu (C6): Run now, Pause/Resume, Edit…, Open target, Archive, Delete…. */}
          <IconButton size="sm" label={t('auto8.more')} icon={<MoreHorizontal />} aria-haspopup="menu" data-testid="auto8-title-menu"
                      onClick={event => openMenu(event, () => menuFor(schedule, target), event.currentTarget)} />
        </span>
      </header>
      <div className="a8-grid2">
        <Card variant="padded" className="a8-card" data-testid="auto8-when">
          <p className="a8-cap">{t('auto8.when')}</p>
          <strong className="a8-big">{frequencySummary(schedule.trigger, t)}</strong>
          <p className="a8-line">
            {t('auto8.timeZone')} {schedule.timezone} · {t(misfirePolicyLabelKey(schedule.misfire_policy))}
          </p>
          {schedule.status === 'active' && (
            <p className="a8-line">{t('auto8.nextRun')} <strong>{nextRunLong(schedule.next_run_at, t)}</strong></p>
          )}
        </Card>
        <Card variant="padded" className="a8-card" data-testid="auto8-target">
          <p className="a8-cap">{t(target.kind === 'bot' ? 'auto8.target.bot' : 'auto8.target.session')}</p>
          <strong className="a8-big a8-who"><TargetFace target={target} size={22} />{targetName(target, t)}</strong>
          <p className="a8-line">{t(target.kind === 'bot' ? 'auto8.target.botLine' : 'auto8.target.sessionLine')}</p>
          <button type="button" className="a8-link" data-testid="auto8-open-target" onClick={() => links.openTarget(target)}>
            {t('auto8.openTarget')}<ArrowUpRight aria-hidden />
          </button>
        </Card>
      </div>
      <Section title={t('auto8.prompt')} data-testid="auto8-prompt">
        <Card variant="padded"><p className="a8-prompt">{schedule.prompt}</p></Card>
      </Section>
      <Section title={t('auto8.recentRuns')} data-testid="auto8-runs">
        <Card>
          {runs.length === 0 && (
            <Row className="a8-run-none" label={detail.runs.loading ? t('timer.loading') : t('auto8.noRuns')} />
          )}
          {runs.map(run => (
            <Row
              key={run.id}
              className="a8-run"
              data-testid={`auto8-run-${run.id}`}
              label={runTimeWords(run.scheduled_for, t)}
              help={[run.summary ?? null, runDurationLabel(run)].filter(Boolean).join(' · ') || undefined}
              control={(
                <>
                  <span className="a8-st"><StatusDot tone={runChipTone(run)} size="sm" />{t(runStatusLabelKey(run.status))}</span>
                  {run.target_session_id && (
                    <button type="button" className="a8-link" data-testid={`auto8-open-run-${run.id}`}
                            onClick={() => links.openRun(run.target_session_id!, run.id)}>
                      {t('auto8.openRun')}<ArrowUpRight aria-hidden />
                    </button>
                  )}
                </>
              )}
            />
          ))}
        </Card>
      </Section>
    </div>
  );
}

/** A right-anchored sheet (New automation, Edit). */
function Sheet({ title, testId, onClose, children, footer }: {
  title: string;
  testId: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const t = useT();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <aside className="a8-sheet" role="dialog" aria-label={title} data-testid={testId}>
      <header className="a8-sheet-head">
        <h2>{title}</h2>
        <button type="button" className="tb-icon" aria-label={t('common.close')} onClick={onClose}><X aria-hidden /></button>
      </header>
      <div className="a8-sheet-body">{children}</div>
      {footer && <footer className="a8-sheet-foot">{footer}</footer>}
    </aside>
  );
}

/**
 * New automation (mock 5 `--new`, Q9): frequency (the 0.7.7 trigger form,
 * never raw cron), time zone (C5), the misfire choice, the target (a Bot
 * or a Session; fixed when opened from a bot page) and the prompt.
 */
export function NewAutomationSheet({ bots, sessions, fixedBot, fixedSession, onClose, onCreated }: {
  bots: readonly BotView[];
  sessions: readonly Session[];
  fixedBot?: BotView | null;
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
  const [botId, setBotId] = useState(fixedBot?.id ?? bots[0]?.id ?? '');
  const sessionChoices = sessions.filter(session => session.archived === 0 && session.type !== 'manager' && !bots.some(bot => bot.sessionId === session.id));
  const [sessionId, setSessionId] = useState(fixedSession?.id ?? sessionChoices[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const patch = (partial: Partial<ScheduleDraft>) => { setDraft(previous => ({ ...previous, ...partial })); setError(null); };

  const save = async () => {
    const trigger = draftTrigger(draft);
    if (!trigger) { setError(t('schedule.form.error.onceInvalid')); return; }
    const invalid = validateScheduleDraft({ name: draft.name, prompt: draft.prompt, trigger });
    if (invalid) { setError(t(invalid)); return; }
    const toBot = !!fixedBot || (!fixedSession && kind === 'bot');
    const targetBot = toBot ? fixedBot ?? bots.find(candidate => candidate.id === botId) ?? null : null;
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
    <Sheet
      title={fixedBot ? t('auto8.new.forBot').replace('{bot}', fixedBot.name)
        : fixedSession ? t('auto8.new.forSession').replace('{session}', fixedSession.name ?? t('coding.session.untitled')) : t('auto8.new.title')}
      testId="auto8-new"
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn8" onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" className="btn8 primary8" data-testid="auto8-new-save" disabled={saving} onClick={() => void save()}>{t('schedule.form.save')}</button>
        </>
      )}
    >
      <label className="field8">
        <span className="cap8">{t('schedule.form.name')}</span>
        <input className="schedule-input input8" data-testid="auto8-new-name" value={draft.name}
               placeholder={t('auto8.new.namePlaceholder')} onChange={event => patch({ name: event.target.value })} />
      </label>
      <FrequencyEditor draft={draft} readOnly={false} onChange={patch} />
      <label className="field8">
        <span className="cap8">{t('auto8.timeZone')}</span>
        <TimeZoneSelect value={zone} onChange={setZone} />
      </label>
      <fieldset className="field8 a8-radios">
        <legend className="cap8">{t('auto8.new.missed')}</legend>
        {(['skip', 'run_once'] as ScheduleMisfirePolicy[]).map(policy => (
          <label key={policy}>
            <input type="radio" name="auto8-misfire" checked={draft.misfirePolicy === policy} onChange={() => patch({ misfirePolicy: policy })} />
            {t(misfirePolicyLabelKey(policy))}
          </label>
        ))}
      </fieldset>
      <div className="field8">
        <span className="cap8">{t('auto8.new.target')}</span>
        {fixedBot ? (
          <span className="a8-fixed" data-testid="auto8-new-fixed"><BotAvatar bot={fixedBot} size={18} />{fixedBot.name}</span>
        ) : fixedSession ? (
          <span className="a8-fixed" data-testid="auto8-new-fixed"><AgentLogo proxy={sessionLogo(fixedSession)} size={18} className="a8-logo" />{fixedSession.name}</span>
        ) : (
          <>
            <div className="seg8 sm" role="radiogroup">
              <button type="button" role="radio" aria-checked={kind === 'bot'} className={kind === 'bot' ? 'on' : ''}
                      data-testid="auto8-new-target-bot" onClick={() => setKind('bot')}>{t('auto8.filter.bot')}</button>
              <button type="button" role="radio" aria-checked={kind === 'session'} className={kind === 'session' ? 'on' : ''}
                      data-testid="auto8-new-target-session" onClick={() => setKind('session')}>{t('auto8.filter.session')}</button>
            </div>
            {kind === 'bot' ? (
              <select className="schedule-input input8" data-testid="auto8-new-bot" value={botId} onChange={event => setBotId(event.target.value)}>
                {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </select>
            ) : (
              <select className="schedule-input input8" data-testid="auto8-new-session" value={sessionId} onChange={event => setSessionId(event.target.value)}>
                {sessionChoices.map(session => <option key={session.id} value={session.id}>{session.name}</option>)}
              </select>
            )}
          </>
        )}
        <p className="a8-note"><Info aria-hidden />{t(fixedBot ? 'auto8.new.noteBot' : fixedSession ? 'auto8.new.noteSession' : 'auto8.new.note')}</p>
      </div>
      <label className="field8">
        <span className="cap8">{t('schedule.form.prompt')}</span>
        <textarea className="schedule-input input8 a8-textarea" rows={4} data-testid="auto8-new-prompt" value={draft.prompt}
                  onChange={event => patch({ prompt: event.target.value })} />
      </label>
      {error && <p className="a8-error" role="alert" data-testid="auto8-new-error">{error}</p>}
    </Sheet>
  );
}

function EditAutomationSheet({ schedule, sessions, onClose, onOpenConversation }: {
  schedule: Schedule;
  sessions: readonly Session[];
  onClose: () => void;
  onOpenConversation: (sessionId: string) => void;
}) {
  const t = useT();
  return (
    <Sheet title={t('auto8.edit.title').replace('{name}', schedule.name)} testId="auto8-edit" onClose={onClose}>
      <DefinitionForm
        schedule={schedule}
        controlSession={sessions.find(session => session.id === schedule.control_session_id) ?? null}
        onOpenConversation={onOpenConversation}
        onSaved={onClose}
        withTimeZone
      />
    </Sheet>
  );
}

function useAutomationList() {
  return useScheduleList(ALL_STATUSES);
}

/** + New, disabled with the reason where the adapter can't create (M6.H). */
function NewButton({ label, primary, testId, onClick }: { label: string; primary?: boolean; testId: string; onClick: () => void }) {
  const t = useT();
  const canCreate = automationsApi().capabilities.create;
  return (
    <button type="button" className={`btn8${primary ? ' primary8' : ''}`} data-testid={testId} disabled={!canCreate}
            title={canCreate ? undefined : t('auto8.new.unavailable')} aria-describedby={canCreate ? undefined : `${testId}-why`}
            onClick={onClick}>
      <Plus aria-hidden />{label}
    </button>
  );
}

/** One quiet line under a header saying why + New is off. */
function CreateGateNote({ id }: { id: string }) {
  const t = useT();
  if (automationsApi().capabilities.create) return null;
  return <p className="a8-gate" id={id} data-testid="auto8-create-gated"><Info aria-hidden />{t('auto8.new.unavailable')}</p>;
}

/**
 * Settings › Automations (v0.8.2 WS-3c; settings-shell.html List-detail
 * variant, mock 5): the shell's title row carries the target filter and
 * **New**; below it the cross-bot list grouped by status (Completed and
 * Archived folded) and the selected automation in the detail well. **New**
 * targets a Bot or a Session (Q9). TimerView stays a separate tab type (Q9).
 */
export function AutomationsSettingsPage({ bots, sessions, links }: {
  bots: readonly BotView[];
  sessions: readonly Session[];
  links: AutomationLinks;
}) {
  const t = useT();
  const list = useAutomationList();
  const [filter, setFilter] = useState<TargetFilter>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [open, setOpen] = useState<Record<ScheduleStatus, boolean>>({ active: true, paused: true, completed: false, archived: false });
  const [sheet, setSheet] = useState<{ kind: 'new' } | { kind: 'edit'; schedule: Schedule } | null>(null);
  const canCreate = automationsApi().capabilities.create;
  const all = list.schedules
    .filter(schedule => !deletedIds.has(schedule.id))
    .map(schedule => ({ schedule, target: automationTarget(schedule, bots, sessions) }));
  const rows = all.filter(row => filter === 'all' || row.target.kind === filter);
  const current = selected && rows.some(row => row.schedule.id === selected)
    ? selected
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
    setSelected(schedule.id);
    void list.refresh();
  };
  const newButton = (
    <Button variant="primary" size="sm" icon={<Plus />} data-testid="auto8-new-button" disabled={!canCreate}
            title={canCreate ? undefined : t('auto8.new.unavailable')} aria-describedby={canCreate ? undefined : 'auto8-new-button-why'}
            onClick={() => setSheet({ kind: 'new' })}>
      {t('auto8.new')}
    </Button>
  );

  const listColumn = (
    <>
      <CreateGateNote id="auto8-new-button-why" />
      {list.loading && list.schedules.length === 0 && <p className="a8-empty">{t('timer.loading')}</p>}
      {list.error && <p className="a8-error" role="alert">{list.error}</p>}
      {!list.loading && !list.error && all.length > 0 && rows.length === 0 && (
        <p className="a8-empty" data-testid="auto8-no-match">{t('auto8.v082.noMatch')}</p>
      )}
      {ALL_STATUSES.map(status => {
        const group = rows.filter(row => row.schedule.status === status);
        if (group.length === 0) return null;
        return (
          <StatusGroup key={status} status={status} count={group.length} open={open[status]}
                       onToggle={() => setOpen(previous => ({ ...previous, [status]: !previous[status] }))}>
            {group.map(row => (
              <AutomationRow key={row.schedule.id} schedule={row.schedule} target={row.target} showTarget
                             selected={row.schedule.id === current} onSelect={() => setSelected(row.schedule.id)} />
            ))}
          </StatusGroup>
        );
      })}
    </>
  );

  return (
    <div className="a8-page" data-testid="auto8-settings">
      <ListDetailHeaderActions testId="auto8-head">
        {!empty && (
          <Segmented<TargetFilter>
            size="sm"
            label={t('auto8.v082.filterLabel')}
            value={filter}
            onValueChange={setFilter}
            testIdPrefix="auto8-filter"
            options={(['all', 'bot', 'session'] as TargetFilter[]).map(key => ({ value: key, label: t(`auto8.filter.${key}`) }))}
          />
        )}
        {newButton}
      </ListDetailHeaderActions>
      {empty ? (
        <EmptyState
          className="a8-page-empty"
          data-testid="auto8-empty"
          icon={<CalendarClock />}
          title={t('auto8.v082.empty.title')}
          description={t(canCreate ? 'auto8.v082.empty.body' : 'auto8.v082.empty.bodyNoCreate')}
          action={canCreate ? (
            <Button variant="primary" icon={<Plus />} data-testid="auto8-empty-new" onClick={() => setSheet({ kind: 'new' })}>{t('auto8.new.title')}</Button>
          ) : undefined}
        />
      ) : (
        <ListDetail
          className="a8-ld"
          listWidth={352}
          listLabel={t('auto8.title')}
          list={listColumn}
          detail={current
            ? <AutomationDetail scheduleId={current} bots={bots} sessions={sessions} links={links} onEdit={schedule => setSheet({ kind: 'edit', schedule })} onDeleted={deleted} />
            : <EmptyState className="a8-detail-empty" kind={rows.length === 0 && all.length > 0 ? 'no-results' : 'empty'} icon={<CalendarClock />}
                          title={t('auto8.v082.pick.title')} description={t('auto8.pick')} />}
        />
      )}
      {sheet?.kind === 'new' && <NewAutomationSheet bots={bots} sessions={sessions} onClose={() => setSheet(null)} onCreated={created} />}
      {sheet?.kind === 'edit' && (
        <EditAutomationSheet schedule={sheet.schedule} sessions={sessions} onClose={() => setSheet(null)} onOpenConversation={openSession} />
      )}
    </div>
  );
}

/**
 * A bot's Automations tab (mock 4 `--automations`): the same rows, health
 * and pause as Settings › Automations, filtered to this bot, with **+ New
 * for {bot}** and a link to the cross-bot list.
 */
export function BotAutomationsTab({ bot, bots, sessions, links, onOpenAutomation, onOpenSettings }: {
  bot: BotView;
  bots: readonly BotView[];
  sessions: readonly Session[];
  links: AutomationLinks;
  onOpenAutomation: (schedule: Schedule) => void;
  onOpenSettings: () => void;
}) {
  const t = useT();
  const list = useAutomationList();
  const openMenu = useContextMenu();
  const [sheet, setSheet] = useState<{ kind: 'new' } | { kind: 'edit'; schedule: Schedule } | null>(null);
  const menuFor = useAutomationMenu(links, schedule => setSheet({ kind: 'edit', schedule }), scheduleId => {
    void list.refresh().finally(() => { unmarkScheduleDeleting(scheduleId); });
  });
  const mine = botAutomations(list.schedules, bot).filter(schedule => schedule.status !== 'archived');
  const target: AutomationTarget = { kind: 'bot', bot, sessionId: bot.sessionId ?? '' };
  return (
    <div className="a8-bot" data-testid="bot-automations">
      <header className="a8-bot-head">
        <div>
          <h2>{t('auto8.bot.title').replace('{bot}', bot.name)}</h2>
          <p>{t('auto8.bot.line').replace('{bot}', bot.name)}</p>
        </div>
        <NewButton primary label={t('auto8.new.forBot').replace('{bot}', bot.name)} testId="auto8-new-for-bot" onClick={() => setSheet({ kind: 'new' })} />
      </header>
      <CreateGateNote id="auto8-new-for-bot-why" />
      <section className="card8 a8-bot-card">
        {list.loading && mine.length === 0 && <p className="a8-empty">{t('timer.loading')}</p>}
        {!list.loading && mine.length === 0 && <p className="a8-empty" data-testid="auto8-bot-empty">{t('auto8.bot.empty').replace('{bot}', bot.name)}</p>}
        {mine.map((schedule, index) => (
          <div key={schedule.id} className={`row8 a8-bot-row${index > 0 ? ' inset8' : ''}`} data-testid={`auto8-bot-row-${schedule.id}`}>
            <CalendarClock aria-hidden className="a8-row-icon" />
            <button type="button" className="row8-text a8-open" onClick={() => onOpenAutomation(schedule)}>
              <strong>{schedule.name}</strong>
              <span>{[frequencySummary(schedule.trigger, t), schedule.timezone !== systemTimeZone() ? schedule.timezone : null].filter(Boolean).join(' · ')}</span>
            </button>
            <span className="a8-row-next">{schedule.status === 'active' ? nextRunWords(schedule.next_run_at, t) : '—'}</span>
            <span className="a8-row-last">
              {schedule.last_run_at ? t('auto8.last').replace('{time}', runTimeWords(schedule.last_run_at, t)) : ''}
            </span>
            <span className="pill8" data-tone={statusTone(schedule.status)}>{t(scheduleStatusLabelKey(schedule.status))}</span>
            <button type="button" className="tb-icon" aria-label={t('auto8.more')} data-testid={`auto8-bot-more-${schedule.id}`}
                    onClick={event => openMenu(event, () => menuFor(schedule, target), event.currentTarget)}>
              <MoreHorizontal aria-hidden />
            </button>
          </div>
        ))}
      </section>
      <button type="button" className="link8 a8-settings-link" data-testid="auto8-open-settings" onClick={onOpenSettings}>
        {t('auto8.bot.all')}<ArrowUpRight aria-hidden />
      </button>
      {sheet?.kind === 'new' && (
        <NewAutomationSheet bots={bots} sessions={sessions} fixedBot={bot} onClose={() => setSheet(null)} onCreated={() => { void list.refresh(); }} />
      )}
      {sheet?.kind === 'edit' && (
        <EditAutomationSheet schedule={sheet.schedule} sessions={sessions} onClose={() => setSheet(null)}
                             onOpenConversation={() => links.openTarget(target)} />
      )}
    </div>
  );
}
