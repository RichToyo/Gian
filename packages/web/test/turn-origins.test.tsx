/**
 * S11 · Source labels on individual turns (PRD §5.3 / I4; M5.5, M5.7,
 * M1.13, M3.6). A bot's stream labels every user turn, in transcript order,
 * with where it came from — DM, #channel, Thread · #channel, Automation,
 * Connector, Workbench — joined on stable identities only (the reserved
 * `origin` field, the schedule-run provenance, the delivery id). A turn
 * with no such metadata reads "Unknown source"; nothing is guessed from
 * timing, text or a bare event.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { BotEvent } from '../src/bots/bots-client.js';
import type { MsgItem, TranscriptItem } from '../src/types.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { Transcript } from '../src/transcript/Transcript.js';
import { TurnOriginContext, eventOrigin, reservedOrigin, turnOriginResolver } from '../src/botsv8/turn-origins.js';
import { applyEnvelope } from '../src/transcript/apply.js';
import type { EventEnvelope } from '@gian/shared';

let seq = 0;
function user(id: string, extra: Partial<MsgItem> & Record<string, unknown> = {}): MsgItem {
  seq += 1;
  return { kind: 'user', id, text: `turn ${id}`, exec: 'claude', ts: 1_700_000_000_000 + seq * 60_000, turn: seq, ...extra } as MsgItem;
}
function reply(id: string, turn: number): TranscriptItem {
  return { kind: 'assistant', id, text: `reply ${id}`, exec: 'claude', ts: 1_700_000_000_000 + turn * 60_000 + 1, turn } as TranscriptItem;
}
function event(id: string, source: string, payload: Record<string, unknown>): BotEvent {
  return { id, botId: 'b1', jobId: null, source, kind: 'message', key: id, payload, wake: true, state: 'done', error: null, createdAt: 1, seenAt: 1, delivery: 'seen' };
}

/** One bot conversation with a turn from every origin, in order (fixture). */
const EVENTS: BotEvent[] = [
  event('e-dm', 'user', { deliveryId: 'd-dm', channelKind: 'dm' }),
  event('e-ch', 'user', { deliveryId: 'd-ch', channelName: 'release' }),
  event('e-th', 'user', { deliveryId: 'd-th', channelName: 'release', threadRootId: 'root-1' }),
  event('e-co', 'connector', { deliveryId: 'd-co', connector: 'CI webhooks' }),
  event('e-bare', 'user', { deliveryId: 'd-bare' }),
  event('e-bot', 'bot', { deliveryId: 'd-bot' }),
];
const TURNS: MsgItem[] = [
  user('dm', { deliveryId: 'd-dm' }),
  user('channel', { deliveryId: 'd-ch' }),
  user('thread', { deliveryId: 'd-th' }),
  user('automation', { scheduledTask: { schedule_id: 's1', run_id: 'run-7', schedule_name: 'Nightly e2e' } }),
  user('connector', { deliveryId: 'd-co' }),
  user('workbench', { origin: { kind: 'workbench', eventId: 'ev-wb' } }),
  user('bare', { deliveryId: 'd-bare' }),
  user('no-meta'),
  user('by-bot', { deliveryId: 'd-bot' }),
];

describe('turn origins: stable ids only', () => {
  const resolve = turnOriginResolver(EVENTS);

  it('labels a turn of every origin and says how it was joined', () => {
    expect(TURNS.map(turn => { const r = resolve(turn); return [turn.id, r.origin, r.via, r.ref]; })).toEqual([
      ['dm', { kind: 'dm' }, 'delivery', 'd-dm'],
      ['channel', { kind: 'channel', name: 'release' }, 'delivery', 'd-ch'],
      ['thread', { kind: 'thread', channel: 'release' }, 'delivery', 'd-th'],
      ['automation', { kind: 'automation', name: 'Nightly e2e' }, 'schedule-run', 'run-7'],
      ['connector', { kind: 'connector', name: 'CI webhooks' }, 'delivery', 'd-co'],
      ['workbench', { kind: 'workbench' }, 'origin', 'ev-wb'],
      ['bare', { kind: 'unknown' }, 'delivery', 'd-bare'],
      ['no-meta', { kind: 'unknown' }, null, null],
      ['by-bot', { kind: 'unknown' }, null, null],
    ]);
  });

  it('prefers the reserved origin field over every other join', () => {
    const turn = user('both', { origin: { kind: 'channel', channelName: 'ops', entryId: 'entry-1' }, deliveryId: 'd-dm',
      scheduledTask: { schedule_id: 's', run_id: 'r', schedule_name: 'x' } });
    expect(resolve(turn)).toEqual({ origin: { kind: 'channel', name: 'ops' }, via: 'origin', ref: 'entry-1' });
  });

  it('ignores a malformed reserved field instead of guessing', () => {
    expect(reservedOrigin({ origin: { kind: 'channel' } })).toBeNull();
    expect(reservedOrigin({ origin: { kind: 'carrier-pigeon' } })).toBeNull();
    expect(reservedOrigin({ origin: 'dm' })).toBeNull();
    expect(resolve(user('bad', { origin: { kind: 'thread' } }))).toEqual({ origin: { kind: 'unknown' }, via: null, ref: null });
  });

  it('never infers a DM from a bare user event (no channel, no channelKind)', () => {
    expect(eventOrigin(event('x', 'user', {}))).toEqual({ kind: 'unknown' });
    expect(eventOrigin(event('x', 'user', { channelKind: 'dm' }))).toEqual({ kind: 'dm' });
    expect(eventOrigin(event('x', 'timer', { name: 'Digest' }))).toEqual({ kind: 'automation', name: 'Digest' });
  });
});

describe('the bot stream shows one label per turn, chronologically', () => {
  const items: TranscriptItem[] = TURNS.flatMap(turn => [turn as TranscriptItem, reply(`r-${turn.id}`, turn.turn)]);

  it('puts the label above each user turn, in order, and nothing on replies', () => {
    render(
      <LocaleProvider locale="en">
        <TurnOriginContext.Provider value={turnOriginResolver(EVENTS)}>
          <Transcript items={items} pending={false} onApprove={vi.fn()} />
        </TurnOriginContext.Provider>
      </LocaleProvider>,
    );
    const labels = screen.getAllByTestId('turn-origin');
    expect(labels.map(label => label.textContent)).toEqual([
      'DM', 'release', 'Thread · #release', 'Automation · Nightly e2e', 'Connector · CI webhooks', 'Workbench',
      'Unknown source', 'Unknown source', 'Unknown source',
    ]);
    expect(labels.map(label => label.getAttribute('data-via'))).toEqual(['delivery', 'delivery', 'delivery', 'schedule-run', 'delivery', 'origin', 'delivery', null, null]);
    // Each label sits with its own turn.
    const wrap = labels[3]!.parentElement!;
    expect(within(wrap).getByText('turn automation')).toBeInTheDocument();
    expect(screen.getByText('reply r-dm').closest('.src8-turnwrap')).toBeNull();
  });

  it('labels nothing outside a bot page (no resolver)', () => {
    render(<LocaleProvider locale="en"><Transcript items={items} pending={false} onApprove={vi.fn()} /></LocaleProvider>);
    expect(screen.queryByTestId('turn-origin')).toBeNull();
  });
});

describe('reserved fields reach the transcript (web projection, M5.H1)', () => {
  const envelope = (data: Record<string, unknown>) => ({ session_id: 's1', turn: 1, call_id: 'u1', event: 'user_message', ts: 1, data } as unknown as EventEnvelope);

  it("keeps a canonical turn's origin and delivery id for the labels", () => {
    const [item] = applyEnvelope([], envelope({ text: 'ship it', origin: { kind: 'thread', channelName: 'release', entryId: 'e9' }, delivery_id: 'd-77' }), 'claude') as MsgItem[];
    expect(item).toMatchObject({ kind: 'user', origin: { kind: 'thread', channelName: 'release', entryId: 'e9' }, deliveryId: 'd-77' });
    expect(turnOriginResolver([])(item!)).toEqual({ origin: { kind: 'thread', channel: 'release' }, via: 'origin', ref: 'e9' });
  });

  it('adds nothing when the Host sends neither (today)', () => {
    const [item] = applyEnvelope([], envelope({ text: 'hi', origin: ['dm'], delivery_id: '' }), 'claude') as MsgItem[];
    expect(item).not.toHaveProperty('origin');
    expect(item).not.toHaveProperty('deliveryId');
    expect(turnOriginResolver([])(item!).origin).toEqual({ kind: 'unknown' });
  });

  it('handles snake_case pa_events, source=schedule, data.origin aliases, and historical envelope fallbacks', () => {
    const snakeEvents: BotEvent[] = [
      event('s-dm', 'user', { delivery_id: 'd-snake-dm', channel_kind: 'dm' }),
      event('s-ch', 'user', { delivery_id: 'd-snake-ch', channel_name: 'infra' }),
      event('s-th', 'user', { delivery_id: 'd-snake-th', channel_name: 'infra', thread_root_id: 'r-42' }),
      event('s-sched', 'schedule', { delivery_id: 'd-snake-sched', name: 'Morning Digest' }),
    ];
    const resolve = turnOriginResolver(snakeEvents);

    expect(resolve(user('sdm', { deliveryId: 'd-snake-dm' }))).toEqual({ origin: { kind: 'dm' }, via: 'delivery', ref: 'd-snake-dm' });
    expect(resolve(user('sch', { deliveryId: 'd-snake-ch' }))).toEqual({ origin: { kind: 'channel', name: 'infra' }, via: 'delivery', ref: 'd-snake-ch' });
    expect(resolve(user('sth', { deliveryId: 'd-snake-th' }))).toEqual({ origin: { kind: 'thread', channel: 'infra' }, via: 'delivery', ref: 'd-snake-th' });
    expect(resolve(user('ssched', { deliveryId: 'd-snake-sched' }))).toEqual({ origin: { kind: 'automation', name: 'Morning Digest' }, via: 'delivery', ref: 'd-snake-sched' });

    // data.origin with timer/schedule and snake_case keys
    const [timerItem] = applyEnvelope([], envelope({ text: 'tick', origin: { kind: 'timer', label: 'Standup', run_id: 'run-5' }, deliveryId: 'd-camel' }), 'claude') as MsgItem[];
    expect(timerItem?.deliveryId).toBe('d-camel');
    expect(resolve(timerItem!)).toEqual({ origin: { kind: 'automation', name: 'Standup' }, via: 'origin', ref: 'run-5' });

    // Historical turns stored in SQLite prior to structured origin metadata
    expect(resolve(user('hist-dm', { text: '[IM DM (conv_abc123) | epoch 1 | delivered 2026-12-14 08:50 +08:00]\n- hi' }))).toEqual({
      origin: { kind: 'dm' }, via: 'envelope', ref: null,
    });
    expect(resolve(user('hist-ch', { text: '[IM #release (conv_xyz) | epoch 1 | delivered 2026-12-14 08:50 +08:00]\n- ship' }))).toEqual({
      origin: { kind: 'channel', name: 'release' }, via: 'envelope', ref: null,
    });
    expect(resolve(user('hist-ch2', { text: '[IM Channel ops] deploy now' }))).toEqual({
      origin: { kind: 'channel', name: 'ops' }, via: 'envelope', ref: null,
    });
    expect(resolve(user('hist-timer1', { text: '[Gian follow-up] check PR #42' }))).toEqual({
      origin: { kind: 'automation', name: null }, via: 'envelope', ref: null,
    });
    expect(resolve(user('hist-timer2', { text: '[Scheduled] nightly run' }))).toEqual({
      origin: { kind: 'automation', name: null }, via: 'envelope', ref: null,
    });
  });
});

