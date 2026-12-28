/**
 * The form of an automation (Issue #51 / ADR-0053): name, prompt, how often
 * (once, interval or custom, never a raw cron), time zone and what happens to
 * a missed run. The conversation it is bound to is shown and can't be changed.
 * A save dispatches `schedule.update` with the revision the draft started from;
 * on a 409 the canonical state is loaded again, a notice says so and what was
 * typed stays. `EditAutomationDialog` is all of it; New (automations8/AutomationsV8.tsx)
 * takes its frequency.
 */
import { useContext, useEffect, useRef, useState } from 'react';
import type {
  Schedule,
  ScheduleMisfirePolicy,
  ScheduleTrigger,
  Session,
} from '@gian/shared';
import { MIN_INTERVAL_MS } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { SCHEDULE_REVISION_CONFLICT_MESSAGE } from '../operations/schedule.js';
import { useOperationDispatch, useOperationRun } from '../operations/use-operations.js';
import {
  buildCronFromSpec,
  DEFAULT_CUSTOM_FREQUENCY,
  instantToLocalInput,
  intervalPartsToMs,
  intervalToParts,
  localInputToInstant,
  misfirePolicyLabelKey,
  parseCronToSpec,
  validateScheduleDraft,
  type CustomFrequencySpec,
  type IntervalUnit,
} from '../presentation/schedule.js';
import { TimeZoneSelect } from '../automations8/TimeZoneSelect.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { Alert, Button, Dialog, Field, Input, Select, TextArea, TimeInput } from '../ui/index.js';

export interface Draft {
  name: string;
  prompt: string;
  misfirePolicy: ScheduleMisfirePolicy;
  /** The Codex-style "Repeat" row (2026-09-15 owner): users never type a
   *  cron expression — a Custom repeat edits structured rows that compile
   *  to the stored 5-field cron. */
  repeat: 'once' | 'interval' | 'custom';
  onceLocal: string;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  intervalAnchorAt: string | null;
  custom: CustomFrequencySpec;
  /** An existing cron the structured editor cannot express: shown read-only
   *  until the user converts it (picks structured editing). */
  rawCron: string | null;
}

function draftFromSchedule(schedule: Schedule): Draft {
  const trigger = schedule.trigger;
  let custom = DEFAULT_CUSTOM_FREQUENCY;
  let rawCron: string | null = null;
  if (trigger.kind === 'cron') {
    const spec = parseCronToSpec(trigger.expression);
    if (spec) custom = spec;
    else rawCron = trigger.expression;
  }
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    misfirePolicy: schedule.misfire_policy,
    repeat: trigger.kind === 'once' ? 'once' : trigger.kind === 'interval' ? 'interval' : 'custom',
    onceLocal: trigger.kind === 'once' ? instantToLocalInput(trigger.at) : '',
    intervalValue: trigger.kind === 'interval'
      ? intervalToParts(trigger.every_ms).value
      : 30,
    intervalUnit: trigger.kind === 'interval'
      ? intervalToParts(trigger.every_ms).unit
      : 'minutes',
    intervalAnchorAt: trigger.kind === 'interval'
      ? trigger.anchor_at
      : null,
    custom,
    rawCron,
  };
}

export function draftTrigger(draft: Draft): ScheduleTrigger | null {
  switch (draft.repeat) {
    case 'once': {
      const at = localInputToInstant(draft.onceLocal);
      return at ? { kind: 'once', at } : null;
    }
    case 'interval':
      return {
        kind: 'interval',
        every_ms: intervalPartsToMs(draft.intervalValue, draft.intervalUnit),
        anchor_at: draft.intervalAnchorAt ?? new Date().toISOString(),
      };
    case 'custom':
      return draft.rawCron !== null
        ? { kind: 'cron', expression: draft.rawCron }
        : { kind: 'cron', expression: buildCronFromSpec(draft.custom) };
  }
}

export type { Draft as ScheduleDraft };

/** A blank draft for a new automation. */
export function emptyScheduleDraft(): Draft {
  return {
    name: '',
    prompt: '',
    misfirePolicy: 'skip',
    repeat: 'custom',
    onceLocal: '',
    intervalValue: 30,
    intervalUnit: 'minutes',
    intervalAnchorAt: null,
    custom: DEFAULT_CUSTOM_FREQUENCY,
    rawCron: null,
  };
}

/** What the form shows of an automation. A run moves its revision and changes
 *  none of this. */
const shownOf = (schedule: Schedule): string =>
  JSON.stringify([schedule.id, schedule.name, schedule.prompt, schedule.trigger, schedule.timezone, schedule.misfire_policy]);

/** What was typed over `from`, put onto `to`: a field nobody touched takes what
 *  it is now, so a save changes nothing but what somebody typed. */
const FIELDS: readonly (readonly (keyof Draft)[])[] = [
  ['name'], ['prompt'], ['misfirePolicy'],
  ['repeat', 'onceLocal', 'intervalValue', 'intervalUnit', 'intervalAnchorAt', 'custom', 'rawCron'],
];
function draftOnto(draft: Draft, from: Schedule, to: Schedule): Draft {
  const was = draftFromSchedule(from);
  const now = draftFromSchedule(to);
  const untouched = FIELDS.filter(keys => keys.every(key => JSON.stringify(draft[key]) === JSON.stringify(was[key]))).flat();
  return { ...draft, ...Object.fromEntries(untouched.map(key => [key, now[key]])) };
}

function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function EditAutomationDialog({
  schedule,
  controlSession,
  onOpenConversation,
  onReload,
  onClose,
}: {
  schedule: Schedule;
  controlSession: Session | null;
  onOpenConversation: (sessionId: string) => void;
  /** Somebody else changed it, or nobody knows whether it was saved. */
  onReload: () => void;
  onClose: () => void;
}) {
  const t = useT();
  // Behind another view it stays as it is (HoldTab), and no key is for it.
  const inFront = useContext(TabInFrontContext);
  const dispatch = useOperationDispatch();
  const [zone, setZone] = useState(schedule.timezone || systemTimezone());
  const readOnly = schedule.status === 'archived' || schedule.status === 'completed';
  const [draft, setDraft] = useState<Draft>(() => draftFromSchedule(schedule));
  const [dirty, setDirty] = useState(false);
  const [saveRunId, setSaveRunId] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const saveRun = useOperationRun(saveRunId);
  const saving = saveRun?.phase === 'pending';

  // The automation the draft started from; a save is one over this. An
  // untouched form follows what changes elsewhere. A touched one stays, and so
  // does its start: the Host refuses the save, the notice says why, and only
  // the next one goes over what the notice was about.
  const start = useRef(schedule);
  /** Refused, and the newer automation isn't here yet. */
  const refused = useRef(false);
  const version = `${schedule.id}:${schedule.revision}`;
  useEffect(() => {
    if (version === `${start.current.id}:${start.current.revision}`) return;
    const same = shownOf(schedule) === shownOf(start.current);
    const again = refused.current;
    if (dirty && !same && !again) return;
    refused.current = false;
    if (dirty && !same) return takeOver();
    start.current = schedule;
    if (!dirty) {
      setDraft(draftFromSchedule(schedule));
      setZone(schedule.timezone || systemTimezone());
    } else if (again && same) {
      // Only a run came between: nobody has to know.
      setConflict(false);
      save();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, dirty]);

  /** The newer automation under what is typed: the next save goes over it. */
  function takeOver() {
    const from = start.current;
    start.current = schedule;
    setDraft(typed => draftOnto(typed, from, schedule));
    setZone(typed => (typed === (from.timezone || systemTimezone()) ? schedule.timezone || systemTimezone() : typed));
  }

  useEffect(() => {
    if (!saveRun) return;
    if (saveRun.phase === 'confirmed') {
      setSaveRunId(undefined);
      setDirty(false);
      setFormError(null);
      setConflict(false);
      onClose();
    } else if (saveRun.phase === 'failed' || saveRun.phase === 'timed-out') {
      const message = saveRun.error ?? '';
      if (message === SCHEDULE_REVISION_CONFLICT_MESSAGE) {
        // 409: reload canonical state and surface the conflict notice; what
        // was typed stays, so that somebody can save it again deliberately.
        setConflict(true);
        if (schedule.revision === start.current.revision) refused.current = true;
        else takeOver();
        setFormError(null);
        onReload();
      } else {
        setFormError(message || t('schedule.form.error.saveFailed'));
        if (saveRun.phase === 'timed-out') onReload();
      }
      setSaveRunId(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveRun?.phase]);

  const patch = (partial: Partial<Draft>) => {
    setDraft(previous => ({ ...previous, ...partial }));
    setDirty(true);
    setConflict(false);
  };

  function save() {
    const trigger = draftTrigger(draft);
    if (!trigger) {
      setFormError(t('schedule.form.error.onceInvalid'));
      return;
    }
    const invalidKey = validateScheduleDraft({
      name: draft.name,
      prompt: draft.prompt,
      trigger,
    });
    if (invalidKey) {
      setFormError(t(invalidKey));
      return;
    }
    setFormError(null);
    const run = dispatch('schedule.update', {
      scheduleId: schedule.id,
      expectedRevision: start.current.revision,
      name: draft.name.trim(),
      prompt: draft.prompt,
      trigger,
      timezone: zone,
      misfirePolicy: draft.misfirePolicy,
    });
    setSaveRunId(run.id);
  }

  const ownerLine = [
    schedule.control_session_title ?? t('timer.conversation.unknown'),
    [schedule.agent_name, schedule.workspace_name].filter(Boolean).join(' · ') || null,
  ].filter(Boolean);

  return (
    <>
      <HoldTab />
      <Dialog
        open={inFront}
        title={t('auto8.edit.title').replace('{name}', schedule.name)}
        unsaved={dirty}
        busy={saving}
        error={formError}
        errorTestId="schedule-form-error"
        onClose={onClose}
        {...(!readOnly && { onSubmit: save })}
        data-testid="auto8-edit"
        footer={(
          <>
            <Button onClick={onClose}>{t(readOnly ? 'common.close' : 'common.cancel')}</Button>
            {!readOnly && (
              <Button variant="primary" type="submit" data-testid="schedule-save" disabled={!dirty} busy={saving}>
                {saving ? t('schedule.form.saving') : t('schedule.form.save')}
              </Button>
            )}
          </>
        )}
      >
        {conflict && (
          <Alert tone="warning" role="alert" data-testid="schedule-conflict">{t('schedule.form.conflict')}</Alert>
        )}
        <Field group label={t('schedule.form.runsIn')}>
          <div className="schedule-runsin">
            <span className="schedule-static ellip" data-testid="schedule-conversation">
              {ownerLine.join(' — ')}
            </span>
            <Button size="sm" variant="ghost"
              className="schedule-openchat"
              data-testid="schedule-open-chat"
              disabled={!controlSession}
              onClick={() => {
                if (!controlSession) return;
                if (!dirty) onClose();
                onOpenConversation(controlSession.id);
              }}>
              {t('schedule.form.openChat')}
            </Button>
          </div>
        </Field>
        <Field label={t('schedule.form.name')}>
          <Input
            data-testid="schedule-field-name"
            value={draft.name}
            disabled={readOnly}
            onChange={event => patch({ name: event.target.value })}
          />
        </Field>
        <Field label={t('schedule.form.prompt')}>
          <TextArea
            data-testid="schedule-field-prompt"
            value={draft.prompt}
            disabled={readOnly}
            rows={5}
            onChange={event => patch({ prompt: event.target.value })}
          />
        </Field>
        <FrequencyEditor draft={draft} readOnly={readOnly} onChange={patch} />
        <Field label={t('auto8.timeZone')}>
          <TimeZoneSelect value={zone} disabled={readOnly} testId="schedule-field-timezone"
                          onChange={next => { setZone(next); setDirty(true); }} />
        </Field>
        <Field label={t('schedule.form.misfire')}>
          <Select
            data-testid="schedule-field-misfire"
            value={draft.misfirePolicy}
            disabled={readOnly}
            onValueChange={policy => patch({ misfirePolicy: policy as ScheduleMisfirePolicy })}
            options={(['skip', 'run_once'] as const).map(policy => ({ value: policy, label: t(misfirePolicyLabelKey(policy)) }))}
          />
        </Field>
      </Dialog>
    </>
  );
}

/** Codex-style frequency card (2026-09-15 owner): label left, control
 *  right, hairline between rows. Compiles to the stored trigger model —
 *  users never type a cron expression. */
export function FrequencyEditor({
  draft,
  readOnly,
  onChange,
}: {
  draft: Draft;
  readOnly: boolean;
  onChange: (partial: Partial<Draft>) => void;
}) {
  const t = useT();
  const custom = draft.custom;
  const patchCustom = (partial: Partial<CustomFrequencySpec>) => {
    onChange({ custom: { ...custom, ...partial }, ...(draft.rawCron !== null ? { rawCron: null } : {}) });
  };
  const unitKey = custom.repeats === 'hourly'
    ? 'schedule.interval.hours'
    : custom.repeats === 'monthly'
      ? 'schedule.freq.unit.months'
      : 'schedule.interval.days';
  const [onceDay = '', onceTime = ''] = draft.onceLocal.split('T');
  const once = (day: string, time: string) => onChange({ onceLocal: day || time ? `${day}T${time}` : '' });
  const showEvery = custom.repeats === 'hourly' || custom.repeats === 'daily' || custom.repeats === 'monthly';

  return (
    <Field group label={t('schedule.form.trigger')}>
      <div className="schedule-freq" data-testid="schedule-frequency">
        <div className="schedule-freq-row">
          <span className="schedule-freq-label">{t('schedule.freq.repeat')}</span>
          <Select
            aria-label={t('schedule.freq.repeat')}
            data-testid="schedule-repeat"
            value={draft.repeat}
            disabled={readOnly}
            onValueChange={repeat => onChange({ repeat: repeat as Draft['repeat'] })}
            options={(['once', 'interval', 'custom'] as const).map(repeat => ({ value: repeat, label: t(`schedule.repeat.${repeat}`) }))}
          />
        </div>

        {draft.repeat === 'once' && (
          <div className="schedule-freq-row">
            <span className="schedule-freq-label">{t('schedule.freq.at')}</span>
            <span className="schedule-freq-controls">
              <Input
                type="date"
                className="schedule-freq-date"
                aria-label={t('schedule.freq.date')}
                data-testid="schedule-trigger-once-date"
                value={onceDay}
                disabled={readOnly}
                onChange={event => once(event.target.value, onceTime)}
              />
              <TimeInput
                className="schedule-freq-time"
                aria-label={t('schedule.freq.time')}
                data-testid="schedule-trigger-once-time"
                value={onceTime}
                disabled={readOnly}
                onValueChange={time => once(onceDay, time)}
              />
            </span>
          </div>
        )}

        {draft.repeat === 'interval' && (
          <div className="schedule-freq-row">
            <span className="schedule-freq-label">{t('schedule.freq.every')}</span>
            <span className="schedule-freq-controls">
              <Input
                type="number"
                min={1}
                className="schedule-freq-number"
                aria-label={t('schedule.freq.every')}
                data-testid="schedule-trigger-interval-value"
                value={draft.intervalValue}
                disabled={readOnly}
                onChange={event => onChange({ intervalValue: Number(event.target.value) })}
              />
              <Select
                aria-label={t('schedule.freq.every')}
                data-testid="schedule-trigger-interval-unit"
                value={draft.intervalUnit}
                disabled={readOnly}
                onValueChange={unit => onChange({ intervalUnit: unit as IntervalUnit })}
                options={(['minutes', 'hours', 'days'] as const).map(unit => ({ value: unit, label: t(`schedule.interval.${unit}`) }))}
              />
            </span>
          </div>
        )}

        {draft.repeat === 'custom' && draft.rawCron !== null && (
          <div className="schedule-freq-row">
            <span className="schedule-freq-label">{t('schedule.form.cronRaw')}</span>
            <span className="schedule-freq-controls">
              <code className="schedule-freq-raw" data-testid="schedule-cron-raw">{draft.rawCron}</code>
              {!readOnly && (
                <Button size="sm" variant="ghost" data-testid="schedule-cron-convert" onClick={() => onChange({ rawCron: null })}>
                  {t('schedule.form.cronConvert')}
                </Button>
              )}
            </span>
          </div>
        )}

        {draft.repeat === 'custom' && draft.rawCron === null && (
          <>
            <div className="schedule-freq-row">
              <span className="schedule-freq-label">{t('schedule.freq.repeats')}</span>
              <Select
                aria-label={t('schedule.freq.repeats')}
                data-testid="schedule-repeats"
                value={custom.repeats}
                disabled={readOnly}
                onValueChange={repeats => patchCustom({ repeats: repeats as CustomFrequencySpec['repeats'] })}
                options={(['hourly', 'daily', 'weekly', 'monthly', 'yearly'] as const).map(repeats => ({ value: repeats, label: t(`schedule.repeats.${repeats}`) }))}
              />
            </div>
            {showEvery && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.every')}</span>
                <span className="schedule-freq-controls">
                  <Input
                    type="number"
                    min={1}
                    className="schedule-freq-number"
                    aria-label={t('schedule.freq.every')}
                    data-testid="schedule-custom-every"
                    value={custom.every}
                    disabled={readOnly}
                    onChange={event => patchCustom({ every: Math.max(1, Number(event.target.value)) })}
                  />
                  <span className="schedule-freq-unit">{t(unitKey)}</span>
                </span>
              </div>
            )}
            {custom.repeats === 'hourly' && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.atMinute')}</span>
                <Input
                  type="number"
                  min={0}
                  max={59}
                  className="schedule-freq-number"
                  aria-label={t('schedule.freq.atMinute')}
                  data-testid="schedule-custom-minute"
                  value={custom.minute}
                  disabled={readOnly}
                  onChange={event => patchCustom({
                    minute: Math.min(59, Math.max(0, Number(event.target.value))),
                  })}
                />
              </div>
            )}
            {custom.repeats === 'weekly' && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.on')}</span>
                <span className="schedule-freq-weekdays" role="group" aria-label={t('schedule.freq.on')}>
                  {[0, 1, 2, 3, 4, 5, 6].map(day => {
                    const on = custom.weekdays.includes(day);
                    return (
                      <Button
                        key={day}
                        size="sm"
                        data-testid={`schedule-weekday-${day}`}
                        aria-pressed={on}
                        disabled={readOnly}
                        onClick={() => {
                          const next = on
                            ? custom.weekdays.filter(entry => entry !== day)
                            : [...custom.weekdays, day];
                          // Keep at least one weekday — an empty set is not a
                          // valid weekly schedule.
                          if (next.length > 0) patchCustom({ weekdays: next });
                        }}
                      >
                        {t(`schedule.weekday.short.${day}`)}
                      </Button>
                    );
                  })}
                </span>
              </div>
            )}
            {(custom.repeats === 'monthly' || custom.repeats === 'yearly') && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.onDays')}</span>
                <span className="schedule-freq-controls">
                  <Input
                    type="number"
                    min={1}
                    max={31}
                    className="schedule-freq-number"
                    aria-label={t('schedule.freq.onDays')}
                    data-testid="schedule-custom-monthday"
                    value={custom.monthDay}
                    disabled={readOnly}
                    onChange={event => patchCustom({
                      monthDay: Math.min(31, Math.max(1, Number(event.target.value))),
                    })}
                  />
                  {custom.monthDay > 28 && (
                    <span className="schedule-hint" data-testid="schedule-monthday-hint">
                      {t('schedule.freq.monthDayHint')}
                    </span>
                  )}
                </span>
              </div>
            )}
            {custom.repeats === 'yearly' && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.in')}</span>
                <Select
                  aria-label={t('schedule.freq.in')}
                  data-testid="schedule-custom-month"
                  value={String(custom.month)}
                  disabled={readOnly}
                  onValueChange={month => patchCustom({ month: Number(month) })}
                  options={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(month => ({ value: String(month), label: t(`schedule.month.short.${month}`) }))}
                />
              </div>
            )}
            {custom.repeats !== 'hourly' && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.at')}</span>
                <TimeInput
                  aria-label={t('schedule.freq.at')}
                  data-testid="schedule-custom-time"
                  value={custom.time}
                  disabled={readOnly}
                  onValueChange={time => patchCustom({ time })}
                />
              </div>
            )}
          </>
        )}
      </div>
      {draft.repeat === 'interval'
        && intervalPartsToMs(draft.intervalValue, draft.intervalUnit) < MIN_INTERVAL_MS && (
        <span className="schedule-hint" data-testid="schedule-interval-hint">
          {t('schedule.form.error.intervalTooShort')}
        </span>
      )}
    </Field>
  );
}
