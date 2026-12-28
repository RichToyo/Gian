/**
 * Pure presentation helpers for the Timer surface (Issue #51 / ADR-0053):
 * trigger/status/run formatting shared by the list, the detail Definition
 * form, and the create-confirmation card. All functions are deterministic
 * (no implicit locale or clock access beyond an explicit `now`), so tests
 * can assert exact strings.
 */
import {
  formatClock,
  formatDayTime,
  formatTime,
  MAX_NAME_CODEPOINTS,
  MAX_PROMPT_BYTES,
  MIN_INTERVAL_MS,
  type Schedule,
  type ScheduleMisfirePolicy,
  type ScheduleRun,
  type ScheduleRunStatus,
  type ScheduleStatus,
  type ScheduleTrigger,
} from '@gian/shared';

type Translate = (key: string) => string;

/** The moment of a run, as every time in the app; what can't be read stays as it is. */
export function formatScheduleDateTime(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? iso : formatDayTime(at);
}

/** Relative future label for next_run_at ("in 5m" style); past/invalid
 *  values fall back to the absolute timestamp. */
export function formatNextRun(iso: string | null, t: Translate, now: number = Date.now()): string {
  if (!iso) return '—';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const delta = at - now;
  if (delta < 60_000) {
    return delta <= 0 ? formatScheduleDateTime(iso) : t('schedule.time.soon');
  }
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return t('schedule.time.inMinutes').replace('{n}', String(minutes));
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t('schedule.time.inHours').replace('{n}', String(hours));
  const days = Math.round(hours / 24);
  return t('schedule.time.inDays').replace('{n}', String(days));
}

/** Compact interval label for the list column and the confirmation card. */
export function formatInterval(everyMs: number): string {
  if (everyMs % 86_400_000 === 0) return `${everyMs / 86_400_000}d`;
  if (everyMs % 3_600_000 === 0) return `${everyMs / 3_600_000}h`;
  if (everyMs % 60_000 === 0) return `${everyMs / 60_000}m`;
  return `${Math.round(everyMs / 60_000)}m`;
}

/** Humanized trigger label (2026-09-15 owner: raw cron expressions never
 *  reach the UI — a cron no wording covers falls back to the verbatim
 *  expression). Full: "Weekdays at 09:00", "Once, today at 14:30"; compact
 *  (list rows): "Weekdays 09:00", "Once · today 14:30". */
export function frequencySummary(
  trigger: ScheduleTrigger,
  t: Translate,
  options: { compact?: boolean; now?: number } = {},
): string {
  const at = (when: string, time: string) => t(options.compact ? 'schedule.words.atCompact' : 'schedule.words.at')
    .replace('{when}', when)
    .replace('{time}', formatClock(time));
  switch (trigger.kind) {
    case 'once': {
      const date = new Date(trigger.at);
      if (Number.isNaN(date.getTime())) return `${t('schedule.trigger.once')} · ${trigger.at}`;
      return t(options.compact ? 'schedule.words.onceCompact' : 'schedule.words.once')
        .replace('{when}', at(dayWords(date, t, options.now ?? Date.now()), formatTime(date)));
    }
    case 'interval': {
      const parts = intervalToParts(trigger.every_ms);
      const key = parts.unit === 'minutes' ? 'schedule.frequency.everyMinutes'
        : parts.unit === 'hours' ? 'schedule.frequency.everyHours'
        : 'schedule.frequency.everyDays';
      return t(key).replace('{n}', String(parts.value));
    }
    case 'cron': {
      const spec = parseCronToSpec(trigger.expression);
      if (!spec) {
        const days = cronWeekdays(trigger.expression);
        return days ? at(weekdaysWords(days.weekdays, t), days.time) : trigger.expression;
      }
      const mm = pad2(spec.minute);
      switch (spec.repeats) {
        case 'hourly':
          return spec.every > 1
            ? t('schedule.frequency.hourlyEvery').replace('{n}', String(spec.every)).replace('{mm}', mm)
            : t('schedule.frequency.hourly').replace('{mm}', mm);
        case 'daily':
          return at(spec.every > 1
            ? t('schedule.words.everyDays').replace('{n}', String(spec.every))
            : t('schedule.words.daily'), spec.time);
        case 'weekly':
          return at(weekdaysWords(spec.weekdays, t), spec.time);
        case 'monthly':
          return at(spec.every > 1
            ? t('schedule.words.monthlyEvery').replace('{n}', String(spec.every)).replace('{d}', String(spec.monthDay))
            : t('schedule.words.monthly').replace('{d}', String(spec.monthDay)), spec.time);
        case 'yearly':
          return at(t('schedule.words.yearly')
            .replace('{month}', String(spec.month))
            .replace('{d}', String(spec.monthDay)), spec.time);
      }
    }
  }
}

/** "Weekdays", "Weekends", "Daily", "Mondays", or "Mon, Wed" (Monday first). */
function weekdaysWords(weekdays: readonly number[], t: Translate): string {
  const days = [...new Set(weekdays.map(day => day % 7))].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  const key = days.join(',');
  if (days.length === 7) return t('schedule.words.daily');
  if (key === '1,2,3,4,5') return t('schedule.words.weekdays');
  if (key === '6,0') return t('schedule.words.weekends');
  if (days.length === 1) return t(`schedule.weekday.plural.${days[0]}`);
  return days.map(day => t(`schedule.weekday.abbr.${day}`)).join(', ');
}

/** A "m h * * <days>" cron whose day field has ranges ("1-5") — the words
 *  only; the editor keeps its exact shapes (parseCronToSpec). */
function cronWeekdays(expression: string): { time: string; weekdays: number[] } | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || dom !== '*' || month !== '*') return null;
  if (Number(minute) > 59 || Number(hour) > 23) return null;
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(dow)) return null;
  const weekdays: number[] = [];
  for (const part of dow.split(',')) {
    const [from, to = from] = part.split('-').map(Number) as [number, number?];
    if (from > 7 || to > 7 || to < from) return null;
    for (let day = from; day <= to; day += 1) weekdays.push(day % 7);
  }
  return { time: `${pad2(Number(hour))}:${pad2(Number(minute))}`, weekdays };
}

function startOfDay(at: number): number {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** "today" / "tomorrow" / "yesterday", a weekday within the coming week
 *  ("Mon"), else a date ("Mon 7 Dec", with the year when it differs). */
function dayWords(date: Date, t: Translate, now: number): string {
  const days = Math.round((startOfDay(date.getTime()) - startOfDay(now)) / 86_400_000);
  if (days === 0) return t('schedule.day.today');
  if (days === 1) return t('schedule.day.tomorrow');
  if (days === -1) return t('schedule.day.yesterday');
  if (days > 1 && days < 7) return t(`schedule.weekday.abbr.${date.getDay()}`);
  return dateWords(date, t, now);
}

function dateWords(date: Date, t: Translate, now: number): string {
  const text = `${t(`schedule.weekday.abbr.${date.getDay()}`)} ${date.getDate()} ${t(`schedule.monthAbbr.${date.getMonth() + 1}`)}`;
  return date.getFullYear() === new Date(now).getFullYear() ? text : `${text} ${date.getFullYear()}`;
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** When an automation in a bot's Activity runs: words, or the cron line or the
 *  moment as the Go Host sends them. */
export function watchWords(detail: string, t: Translate): string {
  if (/^[\d*/,-]+ [\d*/,-]+( \S+){3}$/.test(detail)) return frequencySummary({ kind: 'cron', expression: detail }, t);
  if (/^\d{4}-\d\d-\d\dT/.test(detail)) return frequencySummary({ kind: 'once', at: detail }, t);
  return detail;
}

/** A list row's next run: "in 16m", "today 15:00", "tomorrow 07:30",
 *  "Mon 09:00", "Mon 7 Dec 09:00". */
export function nextRunWords(iso: string | null, t: Translate, now: number = Date.now()): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  if (date.getTime() - now < 3_600_000) return formatNextRun(iso, t, now);
  return `${dayWords(date, t, now)} ${formatTime(date)}`;
}

/** The next run in a list: "in 14h", as short as the ages there. */
export function nextRunIn(iso: string | null, t: Translate, now: number = Date.now()): string {
  const minutes = iso ? Math.max(1, Math.round((Date.parse(iso) - now) / 60_000)) : NaN;
  if (!Number.isFinite(minutes)) return '';
  const time = minutes < 60 ? `${minutes}m` : minutes < 24 * 60 ? `${Math.round(minutes / 60)}h` : minutes < 14 * 24 * 60 ? `${Math.round(minutes / 60 / 24)}d` : `${Math.round(minutes / 60 / 24 / 7)}w`;
  return t('schedule.words.in').replace('{time}', time);
}

/** The detail's next run: "Mon 7 Dec at 09:00", "Today at 14:30 (in 16 min)"
 *  ("today …" inside a sentence). */
export function nextRunLong(
  iso: string | null,
  t: Translate,
  now: number = Date.now(),
  options: { inSentence?: boolean } = {},
): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const days = Math.round((startOfDay(date.getTime()) - startOfDay(now)) / 86_400_000);
  const relative = dayWords(date, t, now);
  const day = days === 0 || days === 1
    ? (options.inSentence ? relative : capitalized(relative))
    : dateWords(date, t, now);
  const text = t('schedule.words.at').replace('{when}', day).replace('{time}', formatTime(date));
  const minutes = Math.round((date.getTime() - now) / 60_000);
  return minutes > 0 && minutes < 60 ? `${text} (${t('schedule.words.inMinutes').replace('{n}', String(minutes))})` : text;
}

/** When a run happened: "Today 09:00", "Yesterday 23:00", "Thu 3 Dec 09:00". */
export function runTimeWords(iso: string, t: Translate, now: number = Date.now()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const days = Math.round((startOfDay(date.getTime()) - startOfDay(now)) / 86_400_000);
  const day = days === 0 || days === -1 ? capitalized(dayWords(date, t, now)) : dateWords(date, t, now);
  return `${day} ${formatTime(date)}`;
}

/** The day a thing was made: "28 Nov" (with the year when it differs). */
export function dayMonthWords(iso: string, t: Translate, now: number = Date.now()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const text = `${date.getDate()} ${t(`schedule.monthAbbr.${date.getMonth() + 1}`)}`;
  return date.getFullYear() === new Date(now).getFullYear() ? text : `${text} ${date.getFullYear()}`;
}

/** A run's error in words: the known code's label, then the Host's message;
 *  an unknown code never shows as a key. */
export function runErrorWords(code: string, message: string | null, t: Translate): string {
  const key = runErrorLabelKey(code);
  const label = t(key);
  if (label === key) return message ?? code;
  return message ? `${label}: ${message}` : label;
}

/** What came of a run, in words: why it didn't work, then its summary. The Host
 *  may send the error as a code, as a message (a short code of its own, or free
 *  text), or both. A code nobody has words for says less than a summary. */
export function runOutcomeWords(run: ScheduleRun, t: Translate): string | null {
  const why = run.error_code ? runErrorWords(run.error_code, run.error_message, t)
    : run.error_message ? runErrorWords(run.error_message, null, t) : null;
  if (!why) return run.summary;
  if (!run.summary || run.summary === why) return why;
  return why === run.error_code ? run.summary : `${why} · ${run.summary}`;
}

export function scheduleStatusLabelKey(status: ScheduleStatus): string {
  return `schedule.status.${status}`;
}

export function scheduleStatusReasonLabelKey(reason: Schedule['status_reason']): string | null {
  return reason ? `schedule.statusReason.${reason}` : null;
}

export function runStatusLabelKey(status: ScheduleRunStatus): string {
  return `schedule.run.status.${status}`;
}

/** i18n key for a durable run error code; unknown codes render verbatim. */
export function runErrorLabelKey(code: string): string {
  return `schedule.runError.${code}`;
}

export function misfirePolicyLabelKey(policy: ScheduleMisfirePolicy): string {
  return `schedule.misfire.${policy}`;
}

/** Elapsed run duration ("8s" / "1m 03s" — same style as turn elapsed). */
export function runDurationLabel(run: ScheduleRun): string | null {
  if (!run.started_at) return null;
  const start = Date.parse(run.started_at);
  const end = run.finished_at ? Date.parse(run.finished_at) : Number.NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0
    ? `${minutes}m ${String(seconds).padStart(2, '0')}s`
    : `${seconds}s`;
}

// ── Definition form helpers ────────────────────────────────────────────────

export type IntervalUnit = 'minutes' | 'hours' | 'days';

export const INTERVAL_UNIT_MS: Record<IntervalUnit, number> = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

/** Split every_ms into the largest exact unit for the interval editor. */
export function intervalToParts(everyMs: number): { value: number; unit: IntervalUnit } {
  if (everyMs % INTERVAL_UNIT_MS.days === 0) return { value: everyMs / INTERVAL_UNIT_MS.days, unit: 'days' };
  if (everyMs % INTERVAL_UNIT_MS.hours === 0) return { value: everyMs / INTERVAL_UNIT_MS.hours, unit: 'hours' };
  return { value: Math.max(1, Math.round(everyMs / INTERVAL_UNIT_MS.minutes)), unit: 'minutes' };
}

export function intervalPartsToMs(value: number, unit: IntervalUnit): number {
  return Math.round(value * INTERVAL_UNIT_MS[unit]);
}

/** The Definition form's client-side validation; the Host remains
 *  authoritative (closed error codes surface through the operation run).
 *  Timezone is no longer a draft field (2026-09-15 owner): saves always use
 *  the viewer's system timezone. */
export function validateScheduleDraft(draft: {
  name: string;
  prompt: string;
  trigger: ScheduleTrigger;
}): string | null {
  if (draft.name.trim().length === 0) return 'schedule.form.error.nameRequired';
  if ([...draft.name.trim()].length > MAX_NAME_CODEPOINTS) return 'schedule.form.error.nameTooLong';
  if (draft.prompt.trim().length === 0) return 'schedule.form.error.promptRequired';
  if (new TextEncoder().encode(draft.prompt).length > MAX_PROMPT_BYTES) return 'schedule.form.error.promptTooLong';
  switch (draft.trigger.kind) {
    case 'once':
      if (!Number.isFinite(Date.parse(draft.trigger.at))) return 'schedule.form.error.onceInvalid';
      return null;
    case 'interval':
      if (draft.trigger.every_ms < MIN_INTERVAL_MS) return 'schedule.form.error.intervalTooShort';
      return null;
    case 'cron':
      if (draft.trigger.expression.trim().length === 0) return 'schedule.form.error.cronRequired';
      return null;
  }
}

/** datetime-local input value (local wall time) → RFC3339 instant. */
export function localInputToInstant(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** RFC3339 instant → datetime-local input value (local wall time). */
export function instantToLocalInput(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ── Structured frequency editor (Codex-style, 2026-09-15 owner) ────────────
// The Definition form never exposes a raw cron input: a "Custom" repeat is
// edited as structured rows and compiled to the 5-field cron the Host model
// stores. Only the patterns below round-trip; anything else an agent created
// falls back to a read-only row until the user converts it.

export type FrequencyRepeats = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface CustomFrequencySpec {
  repeats: FrequencyRepeats;
  /** Every N units — only where a 5-field cron can express it
   *  (hourly/daily/monthly). Weekly and yearly are always 1. */
  every: number;
  /** Hourly: minute of the hour (0–59). */
  minute: number;
  /** Daily and longer: local wall time "HH:MM" (24h, zero-padded). */
  time: string;
  /** Weekly: cron weekday numbers (0 = Sunday … 6 = Saturday), at least one. */
  weekdays: number[];
  /** Monthly/Yearly: day of month (1–31). */
  monthDay: number;
  /** Yearly: month (1–12). */
  month: number;
}

export const DEFAULT_CUSTOM_FREQUENCY: CustomFrequencySpec = {
  repeats: 'daily',
  every: 1,
  minute: 0,
  time: '09:00',
  weekdays: [1],
  monthDay: 1,
  month: 1,
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function buildCronFromSpec(spec: CustomFrequencySpec): string {
  const [hourText, minuteText] = spec.time.split(':');
  const hour = Number(hourText);
  const minute = spec.repeats === 'hourly' ? spec.minute : Number(minuteText);
  switch (spec.repeats) {
    case 'hourly':
      return `${minute} ${spec.every > 1 ? `*/${spec.every}` : '*'} * * *`;
    case 'daily':
      return `${minute} ${hour} ${spec.every > 1 ? `*/${spec.every}` : '*'} * *`;
    case 'weekly': {
      const dows = [...new Set(spec.weekdays)].sort((a, b) => a - b).join(',');
      return `${minute} ${hour} * * ${dows.length > 0 ? dows : '*'}`;
    }
    case 'monthly':
      return `${minute} ${hour} ${spec.monthDay} ${spec.every > 1 ? `*/${spec.every}` : '*'} *`;
    case 'yearly':
      return `${minute} ${hour} ${spec.monthDay} ${spec.month} *`;
  }
}

function isNumericField(field: string): boolean {
  return /^\d+$/.test(field);
}

/** Parse a cron step field: bare star → every (1), star-slash-N → every N;
 *  anything else is not a step field (null). */
function parseStepField(field: string): number | null {
  if (field === '*') return 1;
  const match = /^\*\/(\d+)$/.exec(field);
  if (!match) return null;
  const step = Number(match[1]);
  return step >= 1 ? step : null;
}

/** Exact inverse of buildCronFromSpec for the generated patterns (plus plain
 *  numeric variants of the same shapes). Returns null for everything else —
 *  the form shows those as a read-only raw row. */
export function parseCronToSpec(expression: string): CustomFrequencySpec | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  if (!isNumericField(minuteF)) return null;
  const minute = Number(minuteF);
  if (minute > 59) return null;

  // Hourly: "M * * * *" / "M */N * * *"
  const hourStep = parseStepField(hourF);
  if (hourStep !== null && domF === '*' && monthF === '*' && dowF === '*') {
    return { ...DEFAULT_CUSTOM_FREQUENCY, repeats: 'hourly', every: hourStep, minute };
  }

  if (!isNumericField(hourF)) return null;
  const hour = Number(hourF);
  if (hour > 23) return null;
  const time = `${pad2(hour)}:${pad2(minute)}`;

  // Daily: "m h * * *" / "m h */N * *"
  const domStep = parseStepField(domF);
  if (domStep !== null && monthF === '*' && dowF === '*') {
    return { ...DEFAULT_CUSTOM_FREQUENCY, repeats: 'daily', every: domStep, time };
  }

  // Weekly: "m h * * d1,d2"
  if (domF === '*' && monthF === '*' && /^\d+(,\d+)*$/.test(dowF)) {
    const weekdays = dowF.split(',').map(Number);
    if (weekdays.length === 0 || weekdays.some(day => day < 0 || day > 7)) return null;
    return {
      ...DEFAULT_CUSTOM_FREQUENCY,
      repeats: 'weekly',
      weekdays: [...new Set(weekdays.map(day => day % 7))],
      time,
    };
  }

  // Monthly: "m h D * *" / "m h D */N *"
  const monthStep = parseStepField(monthF);
  if (isNumericField(domF) && monthStep !== null && dowF === '*') {
    const monthDay = Number(domF);
    if (monthDay < 1 || monthDay > 31) return null;
    return { ...DEFAULT_CUSTOM_FREQUENCY, repeats: 'monthly', every: monthStep, monthDay, time };
  }

  // Yearly: "m h D MO *"
  if (isNumericField(domF) && isNumericField(monthF) && dowF === '*') {
    const monthDay = Number(domF);
    const month = Number(monthF);
    if (monthDay < 1 || monthDay > 31 || month < 1 || month > 12) return null;
    return { ...DEFAULT_CUSTOM_FREQUENCY, repeats: 'yearly', monthDay, month, time };
  }

  return null;
}
