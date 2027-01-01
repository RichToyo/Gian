/**
 * Words that steer a turn come with the call id of the question that started
 * it. fixtures/steered-turn.json is one turn as a real Host (0.8.5) sends it: a
 * question, words sent in twice, an answer to each. `page` is what it has
 * stored, `searchHit` the same around a search hit: no event ids there.
 */
import { readFileSync } from 'node:fs';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { EventEnvelope, Session } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEvents } from '../src/api.js';
import { SessionRow } from '../src/botsv8/SessionRow.js';
import { useTranscriptHydration } from '../src/controllers/use-transcript-hydration.js';
import { agentLook } from '../src/transcript/authors.js';
import { clearSessionOutbox, keepSent, outboxOf } from '../src/session-outbox.js';
import { applyEnvelope, createOptimisticEcho } from '../src/transcript/apply.js';
import { transcriptItemIdentity } from '../src/transcript/identity.js';
import { translationKey } from '../src/transcript/message-acts.js';
import type { MsgItem, TranscriptItem } from '../src/types.js';
import { MenuProvider } from '../src/ui/index.js';

vi.mock('../src/api.js', async importOriginal => ({ ...(await importOriginal<typeof import('../src/api.js')>()), loadEvents: vi.fn() }));
vi.mock('../src/controllers/approval-choice.js', () => ({ useApprovalChoice: () => ({ request: { category: 'question' }, decide: null }) }));

const recorded = JSON.parse(readFileSync('test/fixtures/steered-turn.json', 'utf8')) as { page: EventEnvelope[]; searchHit: EventEnvelope[] };
const { page, searchHit } = recorded;
/** The same events as they come over the open line. */
const live = page.map(event => {
  const { turn_id: _turnId, sequence: _sequence, ...frame } = event as EventEnvelope & { turn_id: string; sequence: number };
  return frame as EventEnvelope;
});
const [question, first, second] = page.flatMap((event, index) => (event.event === 'user_message' ? [index] : [])) as [number, number, number];
const TURN = page[question]!.call_id;
const sessionId = page[question]!.session_id;

const read = (events: readonly EventEnvelope[], items: TranscriptItem[] = []) => events.reduce((next, event) => applyEnvelope(next, event, 'codex'), items);
const messages = (items: readonly TranscriptItem[] | undefined) => (items ?? []).filter((item): item is MsgItem => item.kind === 'user' || item.kind === 'assistant');
const said = (items: readonly TranscriptItem[] | undefined) => messages(items).map(item => `${item.kind === 'user' ? '>' : '<'} ${item.text}`);
const ALL = [
  '> First question of codex. HOLD',
  "< I'll go through the merged changes first. There are 14 since version 2.3.",
  '> Words sent in',
  '< Answer 1 to the words sent in.',
  '> Second words END',
  '< Answer 2 to the words sent in.',
];

describe('a turn that was steered', () => {
  it.each([['live', live], ['from the page', page], ['around a search hit', searchHit]])('has the question and all words in their order, %s', (_from, events) => {
    const items = read(events);
    expect(said(items)).toEqual(ALL);
    const users = messages(items).filter(item => item.kind === 'user');
    // Search, find and saved translations know the question by the turn's id.
    expect(transcriptItemIdentity(users[0]!)).toBe(`1:user:${TURN}`);
    expect(new Set(users.map(transcriptItemIdentity)).size).toBe(3);
    expect(new Set(users.map(item => translationKey(item, false))).size).toBe(3);
    // The same events again, as after a reconnect: nothing stands twice.
    expect(said(read(events, items))).toEqual(ALL);
  });

  it('keeps the same words sent in again', () => {
    const again = live.map((event, index) => (index === first || index === second ? { ...event, data: { ...event.data, text: ALL[0]!.slice(2) } } : event));
    expect(said(read(again)).filter(line => line === ALL[0])).toHaveLength(3);
  });

  it('keeps a file with the words it was sent with', () => {
    const file = { type: 'localFile', name: 'numbers.csv', mime: 'text/csv', size: 8, path: `/data/attachments/${sessionId}/numbers.csv` };
    const users = messages(read(live.map((event, index) => (index === first ? { ...event, data: { ...event.data, input: [file] } } : event)))).filter(item => item.kind === 'user');
    expect(users.map(item => item.attachments?.length ?? 0)).toEqual([0, 1, 0]);
  });

  it('melts the echo of the question into the question, not into the words', () => {
    const echo = createOptimisticEcho({ sessionId, text: ALL[0]!.slice(2), exec: 'codex' });
    expect(said(read(live, [echo]))).toEqual(ALL);
    expect(read(live, [echo]).some(item => item.kind === 'user' && item.pending)).toBe(false);
  });
});

function useOpenSession({ connectionReady = true, active = sessionId, before = [] as TranscriptItem[] }) {
  const [items, setItems] = useState<Record<string, TranscriptItem[]>>({ [sessionId]: before });
  useTranscriptHydration({
    activeSessionId: active, connectionReady, itemsBySession: items, setItemsBySession: setItems, setPlanStateBySession: () => {},
    sessions: [{ id: sessionId, executor: 'codex' }, { id: 'other', executor: 'codex' }] as Session[],
  });
  return { items: items[sessionId], send: (events: readonly EventEnvelope[]) => setItems(now => ({ ...now, [sessionId]: read(events, now[sessionId]) })), add: (item: TranscriptItem) => setItems(now => ({ ...now, [sessionId]: [...now[sessionId]!, item] })) };
}
type Page = Awaited<ReturnType<typeof loadEvents>>;
const answer = (events: EventEnvelope[]): Page => ({ events, nextCursor: null, hasMore: false });

describe('a steered turn in an open session', () => {
  beforeEach(() => { vi.mocked(loadEvents).mockReset(); });

  it('puts the question over words that came before it was read', async () => {
    let arrive!: (events: Page) => void;
    vi.mocked(loadEvents).mockReturnValueOnce(new Promise(done => { arrive = done; }));
    const { result } = renderHook(() => useOpenSession({}));
    act(() => result.current.send(live.slice(first, second)));
    expect(said(result.current.items)).toEqual(ALL.slice(2, 4));
    await act(async () => arrive(answer(page.slice(0, second))));
    expect(said(result.current.items)).toEqual(ALL.slice(0, 4));
    act(() => result.current.send(live.slice(second)));
    expect(said(result.current.items)).toEqual(ALL);
  });

  it('reads again what came while the line was cut', async () => {
    vi.mocked(loadEvents).mockResolvedValueOnce(answer(page.slice(0, first))).mockResolvedValueOnce(answer(page.slice(0, second)));
    const { result, rerender } = renderHook(props => useOpenSession(props), { initialProps: { connectionReady: true } });
    await waitFor(() => expect(said(result.current.items)).toEqual(ALL.slice(0, 2)));
    rerender({ connectionReady: false });
    rerender({ connectionReady: true });
    await waitFor(() => expect(said(result.current.items)).toEqual(ALL.slice(0, 4)));
    act(() => result.current.send(live.slice(second)));
    expect(said(result.current.items)).toEqual(ALL);
  });

  it('knows by the page, the first and an older one, that words have arrived', async () => {
    for (const id of ['new', 'old', 'nowhere']) keepSent({ id, session: sessionId, text: id, at: 1, by: 'gone', state: 'unsure', draft: { text: id, document: { version: 1, segments: [] }, attachments: [], contextItems: [] } });
    const has = (index: number, send_id: string) => ({ ...page[index]!, data: { ...page[index]!.data, send_id } });
    vi.mocked(loadEvents).mockResolvedValueOnce({ events: [has(second, 'new')], nextCursor: 3, hasMore: true }).mockResolvedValueOnce(answer([has(first, 'old')]));
    const { result } = renderHook(() => {
      const [items, setItems] = useState<Record<string, TranscriptItem[]>>({});
      return useTranscriptHydration({ activeSessionId: sessionId, connectionReady: true, itemsBySession: items, setItemsBySession: setItems, setPlanStateBySession: () => {}, sessions: [{ id: sessionId, executor: 'codex' }] as Session[] });
    });
    await waitFor(() => expect(outboxOf(sessionId).map(item => item.id)).toEqual(['old', 'nowhere']));
    await act(async () => { result.current.loadOlder(sessionId, 'codex'); });
    expect(outboxOf(sessionId).map(item => item.id)).toEqual(['nowhere']);
    clearSessionOutbox();
  });

  it('takes the order of the page, with what is newer behind it and a note where it stood', async () => {
    let arrive!: (events: Page) => void;
    vi.mocked(loadEvents).mockResolvedValueOnce(answer(page.slice(0, first))).mockResolvedValueOnce(answer([])).mockReturnValueOnce(new Promise(done => { arrive = done; }));
    const { result, rerender } = renderHook(props => useOpenSession(props), { initialProps: { active: sessionId } });
    await waitFor(() => expect(said(result.current.items)).toEqual(ALL.slice(0, 2)));
    const note = { kind: 'error', id: 'note', text: 'Only here', ts: page[first]!.ts, turn: 1 } as TranscriptItem;
    rerender({ active: 'other' });
    rerender({ active: sessionId });
    // The first words were missed. The next come before the page does, and the end of the turn repeats every text.
    act(() => result.current.add(note));
    act(() => result.current.send(live.slice(second).map(event => ({ ...event, ts: event.ts + 2_000 }))));
    await act(async () => arrive(answer(page.slice(0, second))));
    expect(said(result.current.items)).toEqual(ALL);
    expect(result.current.items!.findIndex(item => item.id === 'note')).toBeLessThan(result.current.items!.findIndex(item => item.kind === 'user' && item.text === 'Words sent in'));
  });

  it('drops the echo of a message whose event was missed', async () => {
    const echo = { ...createOptimisticEcho({ sessionId, text: ALL[0]!.slice(2), exec: 'codex' }), sendId: 'send-1' };
    const own = page.slice(0, first).map((event, index) => (index === question ? { ...event, data: { ...event.data, send_id: 'send-1' } } : event));
    vi.mocked(loadEvents).mockResolvedValueOnce(answer([])).mockResolvedValueOnce(answer(own));
    const { result, rerender } = renderHook(props => useOpenSession(props), { initialProps: { connectionReady: true, before: [echo] } });
    await waitFor(() => expect(loadEvents).toHaveBeenCalledTimes(1));
    rerender({ connectionReady: false, before: [] });
    rerender({ connectionReady: true, before: [] });
    await waitFor(() => expect(said(result.current.items)).toEqual(ALL.slice(0, 2)));
  });
});

it.each(['com.zhipu.zcode', 'io.minimax.code', 'codex'])('says the name of the agent in Needs you, not its id: %s', executor => {
  const session = { id: 's', name: 'Release notes', executor, status: 'pending', unread: 0, archived: 0, pinned_at: null, updated_at: '2026-12-30T08:00:00Z' } as Session;
  render(<MenuProvider><SessionRow session={session} active={false} needsYou onSelect={() => {}} onPin={() => {}} onArchive={() => {}} /></MenuProvider>);
  expect(screen.getByTestId('session-sub-s')).toHaveTextContent(`${agentLook(session).name} · asks a question`);
  expect(screen.getByTestId('session-row-s')).toHaveAttribute('aria-description', agentLook(session).name);
});
