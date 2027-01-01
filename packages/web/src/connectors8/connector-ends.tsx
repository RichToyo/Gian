/**
 * Where a bot's connector ends by itself (v0.8.8, `features.paLifecycleV2`):
 * after a time, after a number of events, or both. The Host ends it and says so;
 * nothing starts it again, so the page offers a new one.
 */
import { useEffect, useRef, useState } from 'react';
import { formatDayTime } from '@gian/shared';
import type { BotConnector } from '../bots/bots-client.js';
import { useT } from '../i18n/index.js';
import { Field, Input, Select } from '../ui/index.js';
import { countsWork, useHostFeatures } from '../utils/host-features.js';
import { say } from './connector-parts.js';
import type { InboundLink } from './connectors-adapter.js';
import { isOver } from './inbound.js';

type T = ReturnType<typeof useT>;

/** Those that still take events, and those that ended. */
export const liveLinks = (links: readonly InboundLink[]): InboundLink[] => links.filter(({ binding }) => !isOver(binding));
export const overLinks = (links: readonly InboundLink[]): InboundLink[] => links.filter(({ binding }) => isOver(binding));

function inWords(ms: number, t: T): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t('conn8.in.soon');
  if (minutes < 60) return say(t, 'conn8.in.min', { n: minutes });
  const hours = Math.round(minutes / 60);
  return hours < 48 ? say(t, 'conn8.in.h', { n: hours }) : say(t, 'conn8.in.d', { n: Math.round(hours / 24) });
}

const count = (n: number) => n.toLocaleString('en-US');

/** What is left of it, or nothing where it has no end. */
export function leftWords({ expires_at: until, max_events: max, remaining_events: left }: BotConnector, now: number, t: T): string {
  const at = until ? Date.parse(until) : NaN;
  return [
    !Number.isFinite(at) ? '' : at <= now ? t('conn8.end.now') : say(t, 'conn8.end.time', { time: formatDayTime(at, now), left: inWords(at - now, t) }),
    max == null || left == null ? '' : say(t, 'conn8.end.events', { n: count(left), max: count(max) }),
  ].filter(Boolean).join(' · ');
}

/** Why it ended, and when. */
export function overWords({ revocation_reason: reason, revoked_at: at, max_events: max }: BotConnector, now: number, t: T): string {
  const key = reason === 'ttl_expired' ? 'time' : reason === 'max_events_reached' && max ? (max === 1 ? 'event' : 'events') : 'other';
  return say(t, `conn8.over.${key}`, { n: count(max ?? 0), time: at ? formatDayTime(Date.parse(at), now) : '' });
}

// ── The fields in "+ Add" ──

/** What the Host takes (internal/connector/lifecycle.go). */
const MOST_SECONDS = 3650 * 86_400;
const MOST_EVENTS = 2_147_483_647;
const UNIT = { min: 60, h: 3600, d: 86_400 } as const;
type Unit = keyof typeof UNIT;
interface Draft { time: string; unit: Unit; events: string }

/** The same ends once more: the time from its start, not the moment it ended. */
function draftOf(before?: BotConnector): Draft {
  const events = before?.max_events ? String(before.max_events) : '';
  const lasted = before?.expires_at && before.created_at ? Date.parse(before.expires_at) - Date.parse(before.created_at) : NaN;
  if (!Number.isFinite(lasted)) return { time: '', unit: 'd', events };
  const minutes = Math.max(1, Math.round(lasted / 60_000));
  const unit = minutes % 1440 === 0 ? 'd' : minutes % 60 === 0 ? 'h' : 'min';
  return { time: String(minutes * 60 / UNIT[unit]), unit, events };
}

/** A whole number as somebody writes it ("1,000"); null: it isn't one, or too large. */
const whole = (text: string, most: number): number | null => {
  const n = /^(\d+|\d{1,3}(,\d{3})+)$/.test(text.trim()) ? Number(text.replaceAll(',', '')) : 0;
  return n >= 1 && n <= most ? n : null;
};

export interface Ends { ttl_seconds?: number; max_events?: number }
interface Wrong { time?: string; events?: string }

export interface EndsModel {
  /** The Host ends connectors. Without it nothing is asked for, and nothing sent. */
  offered: boolean;
  draft: Draft;
  wrong: Wrong;
  /** Something else is typed than what stood there. */
  changed: boolean;
  change: (part: Partial<Draft>) => void;
  /** What to send. */
  value: Ends;
  /** Whether that is all right; if not, the fields say why. */
  check: () => boolean;
}

export function useEnds(before?: BotConnector): EndsModel {
  const t = useT();
  const offered = countsWork(useHostFeatures());
  const [first] = useState(() => draftOf(before));
  const [draft, setDraft] = useState(first);
  const [wrong, setWrong] = useState<Wrong>({});
  const most = MOST_SECONDS / UNIT[draft.unit];
  const time = draft.time.trim() ? whole(draft.time, most) : undefined;
  const events = draft.events.trim() ? whole(draft.events, MOST_EVENTS) : undefined;
  return {
    offered, draft, wrong,
    changed: offered && (draft.time !== first.time || draft.events !== first.events || (!!draft.time && draft.unit !== first.unit)),
    change: part => { setDraft(now => ({ ...now, ...part })); setWrong({}); },
    value: offered ? { ...(time && { ttl_seconds: time * UNIT[draft.unit] }), ...(events && { max_events: events }) } : {},
    check: () => {
      const about = (max: number) => say(t, 'conn8.add.ends.wrong', { max: count(max) });
      const found: Wrong = offered ? { ...(time === null && { time: about(most) }), ...(events === null && { events: about(MOST_EVENTS) }) } : {};
      setWrong(found);
      return !found.time && !found.events;
    },
  };
}

export function EndFields({ ends, several }: { ends: EndsModel; /** More than one bot is picked. */ several: boolean }) {
  const t = useT();
  const time = useRef<HTMLInputElement>(null);
  const events = useRef<HTMLInputElement>(null);
  const { offered, draft, wrong, change } = ends;
  useEffect(() => { (wrong.time ? time : wrong.events ? events : null)?.current?.focus(); }, [wrong]);
  if (!offered) return null;
  const units: Unit[] = ['min', 'h', 'd'];
  return (
    <>
      <Field group label={t('conn8.add.ends')} error={wrong.time} errorTestId="conn8-add-error" help={t('conn8.add.ends.help')} data-testid="conn8-add-ends">
        <div className="conn-end">
          <Input ref={time} inputMode="numeric" autoComplete="off" aria-label={t('conn8.add.ends.time')} {...(wrong.time && { 'aria-invalid': true as const })} data-testid="conn8-add-time"
                 value={draft.time} onChange={event => change({ time: event.target.value })} />
          <Select aria-label={t('conn8.add.ends.unit')} data-testid="conn8-add-unit" value={draft.unit} onValueChange={unit => change({ unit: unit as Unit })}
                  options={units.map(value => ({ value, label: t(`conn8.add.ends.${value}`) }))} />
        </div>
      </Field>
      <Field label={t('conn8.add.endEvents')} error={wrong.events} errorTestId="conn8-add-error"
             help={[t('conn8.add.endEvents.help'), several && t('conn8.add.endEvents.each')].filter(Boolean).join(' ')}>
        <Input ref={events} className="conn-end-events" inputMode="numeric" autoComplete="off" data-testid="conn8-add-events"
               value={draft.events} onChange={event => change({ events: event.target.value })} />
      </Field>
    </>
  );
}
