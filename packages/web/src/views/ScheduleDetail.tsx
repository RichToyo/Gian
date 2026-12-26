/**
 * The form of an automation (Issue #51 / ADR-0053): name, prompt, how often
 * (once, interval or custom, never a raw cron), time zone and what happens to
 * a missed run. The conversation it is bound to is shown and can't be changed.
 * A save dispatches `schedule.update` with the row's expected_revision; on a
 * 409 the canonical state is loaded again and a notice says so. The sheets of
 * automations8/AutomationsV8.tsx show it, whole (Edit) or its frequency (New).
 */
import { useEffect, useRef, useState } from 'react';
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
import { HoldTab } from '../workbench/dirty-tabs.js';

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

/** A blank draft for a new automation (0.8 New automation sheet). */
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

function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function DefinitionForm({
  schedule,
  controlSession,
  onOpenConversation,
  onSaved,
}: {
  schedule: Schedule;
  controlSession: Session | null;
  onOpenConversation: (sessionId: string) => void;
  onSaved: () => void;
}) {
  const t = useT();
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

  // Re-seed the draft when a different schedule opens, or when canonical
  // state changes underneath an untouched form. Never clobber local edits,
  // nor the first ones: what the form started with isn't seeded again.
  const version = `${schedule.id}:${schedule.revision}`;
  const seeded = useRef(version);
  useEffect(() => {
    if (dirty || seeded.current === version) return;
    seeded.current = version;
    setDraft(draftFromSchedule(schedule));
    setZone(schedule.timezone || systemTimezone());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, dirty]);

  useEffect(() => {
    if (!saveRun) return;
    if (saveRun.phase === 'confirmed') {
      setSaveRunId(undefined);
      setDirty(false);
      setFormError(null);
      setConflict(false);
      onSaved();
    } else if (saveRun.phase === 'failed' || saveRun.phase === 'timed-out') {
      const message = saveRun.error ?? '';
      if (message === SCHEDULE_REVISION_CONFLICT_MESSAGE) {
        // 409: reload canonical state and surface the conflict notice; the
        // user's draft stays intact so they can re-apply deliberately.
        setConflict(true);
        setFormError(null);
        onSaved();
      } else {
        setFormError(message || t('schedule.form.error.saveFailed'));
        if (saveRun.phase === 'timed-out') onSaved();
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
      expectedRevision: schedule.revision,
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
    <div className="schedule-form" data-testid="schedule-definition">
      {dirty && <HoldTab />}
      {conflict && (
        <div className="schedule-conflict" role="alert" data-testid="schedule-conflict">
          {t('schedule.form.conflict')}
        </div>
      )}
      <div className="schedule-field">
        <span className="schedule-label">{t('schedule.form.runsIn')}</span>
        <div className="schedule-runsin">
          <span className="schedule-static ellip" data-testid="schedule-conversation">
            {ownerLine.join(' — ')}
          </span>
          <button
            type="button"
            className="btn sm ghost schedule-openchat"
            data-testid="schedule-open-chat"
            disabled={!controlSession}
            title={t('schedule.form.openChat')}
            onClick={() => {
              if (controlSession) onOpenConversation(controlSession.id);
            }}
          >
            {t('schedule.form.openChat')}
          </button>
        </div>
      </div>
      <label className="schedule-field">
        <span className="schedule-label">{t('schedule.form.name')}</span>
        <input
          type="text"
          className="schedule-input"
          data-testid="schedule-field-name"
          value={draft.name}
          disabled={readOnly}
          onChange={event => patch({ name: event.target.value })}
        />
      </label>
      <label className="schedule-field">
        <span className="schedule-label">{t('schedule.form.prompt')}</span>
        <textarea
          className="schedule-input schedule-prompt"
          data-testid="schedule-field-prompt"
          value={draft.prompt}
          disabled={readOnly}
          rows={5}
          onChange={event => patch({ prompt: event.target.value })}
        />
      </label>
      <FrequencyEditor draft={draft} readOnly={readOnly} onChange={patch} />
      <label className="schedule-field">
        <span className="schedule-label">{t('auto8.timeZone')}</span>
        <TimeZoneSelect value={zone} disabled={readOnly} testId="schedule-field-timezone"
                        onChange={next => { setZone(next); setDirty(true); }} />
      </label>
      <label className="schedule-field">
        <span className="schedule-label">{t('schedule.form.misfire')}</span>
        <select
          className="schedule-input"
          data-testid="schedule-field-misfire"
          value={draft.misfirePolicy}
          disabled={readOnly}
          onChange={event => patch({ misfirePolicy: event.target.value as ScheduleMisfirePolicy })}
        >
          <option value="skip">{t(misfirePolicyLabelKey('skip'))}</option>
          <option value="run_once">{t(misfirePolicyLabelKey('run_once'))}</option>
        </select>
      </label>
      {formError && (
        <div className="schedule-form-error" role="alert" data-testid="schedule-form-error">
          {formError}
        </div>
      )}
      {!readOnly && (
        <div className="schedule-form-actions">
          <button
            type="button"
            className="btn sm primary"
            data-testid="schedule-save"
            disabled={!dirty || saving}
            onClick={save}
          >
            {saving ? t('schedule.form.saving') : t('schedule.form.save')}
          </button>
        </div>
      )}
    </div>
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
  const showEvery = custom.repeats === 'hourly' || custom.repeats === 'daily' || custom.repeats === 'monthly';

  return (
    <div className="schedule-field">
      <span className="schedule-label">{t('schedule.form.trigger')}</span>
      <div className="schedule-freq" data-testid="schedule-frequency">
        <div className="schedule-freq-row">
          <span className="schedule-freq-label">{t('schedule.freq.repeat')}</span>
          <select
            className="schedule-input schedule-freq-select"
            data-testid="schedule-repeat"
            value={draft.repeat}
            disabled={readOnly}
            onChange={event => onChange({ repeat: event.target.value as Draft['repeat'] })}
          >
            <option value="once">{t('schedule.repeat.once')}</option>
            <option value="interval">{t('schedule.repeat.interval')}</option>
            <option value="custom">{t('schedule.repeat.custom')}</option>
          </select>
        </div>

        {draft.repeat === 'once' && (
          <div className="schedule-freq-row">
            <span className="schedule-freq-label">{t('schedule.freq.at')}</span>
            <input
              type="datetime-local"
              className="schedule-input"
              data-testid="schedule-trigger-once-at"
              value={draft.onceLocal}
              disabled={readOnly}
              onChange={event => onChange({ onceLocal: event.target.value })}
            />
          </div>
        )}

        {draft.repeat === 'interval' && (
          <div className="schedule-freq-row">
            <span className="schedule-freq-label">{t('schedule.freq.every')}</span>
            <span className="schedule-freq-controls">
              <input
                type="number"
                min={1}
                className="schedule-input schedule-freq-number"
                data-testid="schedule-trigger-interval-value"
                value={draft.intervalValue}
                disabled={readOnly}
                onChange={event => onChange({ intervalValue: Number(event.target.value) })}
              />
              <select
                className="schedule-input schedule-freq-select"
                data-testid="schedule-trigger-interval-unit"
                value={draft.intervalUnit}
                disabled={readOnly}
                onChange={event => onChange({ intervalUnit: event.target.value as IntervalUnit })}
              >
                <option value="minutes">{t('schedule.interval.minutes')}</option>
                <option value="hours">{t('schedule.interval.hours')}</option>
                <option value="days">{t('schedule.interval.days')}</option>
              </select>
            </span>
          </div>
        )}

        {draft.repeat === 'custom' && draft.rawCron !== null && (
          <div className="schedule-freq-row">
            <span className="schedule-freq-label">{t('schedule.form.cronRaw')}</span>
            <span className="schedule-freq-controls">
              <code className="schedule-freq-raw" data-testid="schedule-cron-raw">{draft.rawCron}</code>
              {!readOnly && (
                <button
                  type="button"
                  className="btn xs ghost"
                  data-testid="schedule-cron-convert"
                  onClick={() => onChange({ rawCron: null })}
                >
                  {t('schedule.form.cronConvert')}
                </button>
              )}
            </span>
          </div>
        )}

        {draft.repeat === 'custom' && draft.rawCron === null && (
          <>
            <div className="schedule-freq-row">
              <span className="schedule-freq-label">{t('schedule.freq.repeats')}</span>
              <select
                className="schedule-input schedule-freq-select"
                data-testid="schedule-repeats"
                value={custom.repeats}
                disabled={readOnly}
                onChange={event => patchCustom({ repeats: event.target.value as CustomFrequencySpec['repeats'] })}
              >
                <option value="hourly">{t('schedule.repeats.hourly')}</option>
                <option value="daily">{t('schedule.repeats.daily')}</option>
                <option value="weekly">{t('schedule.repeats.weekly')}</option>
                <option value="monthly">{t('schedule.repeats.monthly')}</option>
                <option value="yearly">{t('schedule.repeats.yearly')}</option>
              </select>
            </div>
            {showEvery && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.every')}</span>
                <span className="schedule-freq-controls">
                  <input
                    type="number"
                    min={1}
                    className="schedule-input schedule-freq-number"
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
                <input
                  type="number"
                  min={0}
                  max={59}
                  className="schedule-input schedule-freq-number"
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
                      <button
                        key={day}
                        type="button"
                        className={`timer-filter${on ? ' on' : ''}`}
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
                      </button>
                    );
                  })}
                </span>
              </div>
            )}
            {(custom.repeats === 'monthly' || custom.repeats === 'yearly') && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.onDays')}</span>
                <span className="schedule-freq-controls">
                  <input
                    type="number"
                    min={1}
                    max={31}
                    className="schedule-input schedule-freq-number"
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
                <select
                  className="schedule-input schedule-freq-select"
                  data-testid="schedule-custom-month"
                  value={custom.month}
                  disabled={readOnly}
                  onChange={event => patchCustom({ month: Number(event.target.value) })}
                >
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(month => (
                    <option key={month} value={month}>{t(`schedule.month.short.${month}`)}</option>
                  ))}
                </select>
              </div>
            )}
            {custom.repeats !== 'hourly' && (
              <div className="schedule-freq-row">
                <span className="schedule-freq-label">{t('schedule.freq.at')}</span>
                <input
                  type="time"
                  className="schedule-input"
                  data-testid="schedule-custom-time"
                  value={custom.time}
                  disabled={readOnly}
                  onChange={event => {
                    if (/^\d{2}:\d{2}$/.test(event.target.value)) {
                      patchCustom({ time: event.target.value });
                    }
                  }}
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
    </div>
  );
}
