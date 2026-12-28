// The "New" line in a session (v0.8.5): over the first thing the owner had not
// seen when the session came onto the screen, by the Host's
// `first_unread_event_id`. A Host without it has no line.

import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { EventEnvelope, Session, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEvents } from '../src/api.js';
import { useTranscriptHydration } from '../src/controllers/use-transcript-hydration.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { applyEnvelope, type PlanLifecycleState } from '../src/transcript/apply.js';
import type { TranscriptItem } from '../src/types.js';
import { SessionMain } from '../src/views/SessionMain.js';
import { ShowsSession } from '../src/workbench/on-screen.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';

vi.mock('../src/api.js', () => {
  const never = () => new Promise<never>(() => {});
  return {
    loadEvents: vi.fn(),
    loadProxyCapabilities: never, loadProxyModels: never, loadSlashCommands: never,
    loadSessionSlashCommands: never, loadNativeConfig: never, loadChanged: never,
    loadAgents: async () => [],
    EventHistoryLoadError: class extends Error {},
  };
});

const workspace = { id: 'w', name: 'Garden', path: '/tmp/garden', sort_order: 0, hidden: 0, pinned: 0, created_at: '', updated_at: '' } as Workspace;
const NOON = new Date(2026, 4, 4, 12, 0).getTime();
const base = sessionContractFixture({ status: 'done', unread: 1 });
const nothing = () => {};

/** One turn as the Go Host keeps it: every event with an ID of its own. */
function turn(n: number): EventEnvelope[] {
  const event = (part: string, name: string, data: Record<string, unknown>, at: number): EventEnvelope =>
    ({ id: `ev-${n}-${part}`, session_id: base.id, turn: n, call_id: `${part}-${n}`, event: name, ts: NOON + n * 60_000 + at, data });
  return [
    event('ask', 'user_message', { text: `Question ${n}` }, 0),
    event('start', 'state.turn-started', {}, 1),
    event('think', 'activity.reasoning', { text: 'Let me see.', kind: 'summary' }, 2),
    event('say', 'message', { text: `Answer ${n}` }, 3),
    event('end', 'state.turn-completed', {}, 4),
  ];
}
const page = (turns: number[], older: number | null = null) => ({ events: turns.flatMap(turn), nextCursor: older, hasMore: older !== null });

let live: (event: EventEnvelope) => void;
function App({ session, shown = true }: { session: Session; shown?: boolean }) {
  const [items, setItems] = useState<Record<string, TranscriptItem[]>>({});
  const [, setPlans] = useState<Record<string, PlanLifecycleState>>({});
  const history = useTranscriptHydration({ activeSessionId: session.id, connectionReady: true, sessions: [session], itemsBySession: items, setItemsBySession: setItems, setPlanStateBySession: setPlans });
  // As the app's socket does with each event of the live connection.
  live = event => {
    history.markLive(session.id, event);
    setItems(previous => ({ ...previous, [session.id]: applyEnvelope(previous[session.id] ?? [], event, session.executor) }));
  };
  return (
    <LocaleProvider locale="en">
      {shown && <ShowsSession sessionId={session.id} />}
      <SessionMain
        session={session} workspace={workspace} items={items[session.id] ?? []} hydrated history={history.historyBySession[session.id]!}
        onLoadOlder={() => history.loadOlder(session.id, session.executor)} pending={false} queue={[]}
        onSend={nothing} onSendSkill={nothing} onStop={nothing} onApprove={nothing} onQueueAdd={nothing} onQueueRemove={nothing} onQueueUpdate={nothing}
        onQueueClear={nothing} onQueueSendNow={nothing} onSteer={nothing} onSetMode={nothing} onSetModel={nothing} onSetEffort={nothing}
        onSetServiceTier={nothing} onSetNativeConfig={nothing}
      />
    </LocaleProvider>
  );
}
const unread = (id: string | null) => ({ ...base, unread: id ? 1 : 0, first_unread_event_id: id }) as Session;
/** The rows from top to bottom, with the line where it stands. */
const rows = () => [...document.querySelectorAll('.cv-msg, .cv-new')].map(row => (row.classList.contains('cv-new') ? '— New' : /(Question|Answer) \d/.exec(row.textContent!)?.[0] ?? 'steps'));

/** What the browser says about the "New" line: over what is on the screen, on it, or under it. */
let looks: Array<{ line: Element | null; say: IntersectionObserverCallback }>;
const lineIs = (where: 'above' | 'seen' | 'below') => act(() => {
  for (const { line, say } of looks) if (line) {
    say([{ target: line, isIntersecting: where === 'seen', rootBounds: new DOMRect(0, 100, 600, 400), boundingClientRect: new DOMRect(0, where === 'above' ? 20 : where === 'seen' ? 200 : 900, 600, 20) } as unknown as IntersectionObserverEntry], null as never);
  }
});

beforeEach(() => {
  vi.mocked(loadEvents).mockReset();
  looks = [];
  vi.stubGlobal('IntersectionObserver', class {
    private readonly mine: { line: Element | null; say: IntersectionObserverCallback };
    constructor(say: IntersectionObserverCallback) { this.mine = { line: null, say }; looks.push(this.mine); }
    observe(target: Element) { if (target.classList.contains('cv-new')) this.mine.line = target; }
    unobserve() {}
    disconnect() { this.mine.line = null; }
    takeRecords() { return []; }
  });
});
afterEach(() => { vi.unstubAllGlobals(); });


describe('the "New" line in a session', () => {
  it('stands over the first answer the owner has not seen', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2, 3]));
    render(<App session={unread('ev-2-think')} />);
    await screen.findByText('Answer 3');
    expect(rows()).toEqual(['Question 1', 'Answer 1', 'steps', 'Question 2', '— New', 'Answer 2', 'steps', 'Question 3', 'Answer 3', 'steps']);
    expect(screen.getByRole('separator', { name: 'New' })).toBeInTheDocument();
  });

  it('stays while they read, though the Host has forgotten it, and is gone when they come back', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2]));
    const { rerender } = render(<App session={unread('ev-2-think')} />);
    await screen.findByText('Answer 2');
    rerender(<App session={unread(null)} />);
    expect(rows()).toContain('— New');
    rerender(<App session={unread(null)} shown={false} />);
    rerender(<App session={unread(null)} />);
    expect(rows()).not.toContain('— New');
  });

  it('is there again for what came while they were elsewhere', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2]));
    const { rerender } = render(<App session={unread(null)} shown={false} />);
    await screen.findByText('Answer 2');
    rerender(<App session={unread('ev-2-think')} shown={false} />);
    rerender(<App session={unread('ev-2-think')} />);
    rerender(<App session={unread(null)} />);
    expect(rows()).toEqual(['Question 1', 'Answer 1', 'steps', 'Question 2', '— New', 'Answer 2', 'steps']);
  });

  it('does not come for an answer they watched', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2]));
    const { rerender } = render(<App session={unread(null)} />);
    await screen.findByText('Answer 2');
    rerender(<App session={unread('ev-2-think')} />);
    expect(rows()).not.toContain('— New');
  });

  it('comes with the older page that has its place', async () => {
    vi.mocked(loadEvents).mockResolvedValueOnce(page([3], 3)).mockResolvedValueOnce(page([1, 2]));
    const { rerender } = render(<App session={unread('ev-1-think')} shown={false} />);
    await screen.findByText('Answer 3');
    expect(rows()).not.toContain('— New');
    act(() => screen.getByRole('button', { name: 'Load earlier messages' }).click());
    await waitFor(() => expect(rows().slice(0, 3)).toEqual(['Question 1', '— New', 'Answer 1']));
    // And what was there before the older page is still known.
    rerender(<App session={unread('ev-3-think')} shown={false} />);
    expect(rows().slice(-4)).toEqual(['Question 3', '— New', 'Answer 3', 'steps']);
  });

  it('believes a page that comes after the live connection, too', async () => {
    let answer!: (value: ReturnType<typeof page>) => void;
    vi.mocked(loadEvents).mockReturnValue(new Promise(resolve => { answer = resolve; }));
    render(<App session={unread('ev-2-think')} shown={false} />);
    await waitFor(() => expect(loadEvents).toHaveBeenCalledTimes(1));
    act(() => live(turn(2)[3]!));
    await act(async () => { answer(page([1, 2])); });
    await waitFor(() => expect(rows()).toContain('— New'));
  });

  it('knows a turn that came over the live connection, but believes the page', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2]));
    const { rerender } = render(<App session={unread(null)} shown={false} />);
    await screen.findByText('Answer 2');
    // Joined in the middle of turn 2: its first event is the page's.
    act(() => live(turn(2)[3]!));
    rerender(<App session={unread('ev-2-say')} shown={false} />);
    expect(rows()).not.toContain('— New');
    rerender(<App session={unread('ev-2-think')} shown={false} />);
    expect(rows()).toContain('— New');
    // A turn no page has yet.
    act(() => { turn(3).forEach(event => live(event)); });
    rerender(<App session={unread('ev-3-think')} shown={false} />);
    expect(rows().slice(-4)).toEqual(['Question 3', '— New', 'Answer 3', 'steps']);
    expect(loadEvents).toHaveBeenCalledTimes(1);
  });

  it('is not there with a Host that does not say', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2]));
    render(<App session={base} />);
    await screen.findByText('Answer 2');
    expect(base).not.toHaveProperty('first_unread_event_id');
    expect(rows()).toEqual(['Question 1', 'Answer 1', 'steps', 'Question 2', 'Answer 2', 'steps']);
  });
});

describe('the way up to the "New" line of a session', () => {
  const button = () => screen.queryByRole('button', { name: 'New messages' });

  it('is there while the line is further up, and goes there', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2, 3]));
    render(<App session={unread('ev-2-think')} />);
    await screen.findByText('Answer 3');
    expect(button()).toBeNull();
    lineIs('above');
    const went = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => undefined);
    act(() => button()!.click());
    expect(went.mock.contexts).toEqual([screen.getByRole('separator', { name: 'New' })]);
    expect(went).toHaveBeenCalledWith({ block: 'center' });
    expect(button()).toBeNull();
  });

  it('does not come back once the line was seen, nor for a line further down', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2, 3]));
    render(<App session={unread('ev-2-think')} />);
    await screen.findByText('Answer 3');
    lineIs('below');
    expect(button()).toBeNull();
    lineIs('above');
    expect(button()).toBeInTheDocument();
    lineIs('seen');
    expect(button()).toBeNull();
    lineIs('above');
    expect(button()).toBeNull();
  });

  it('is not there without a line: nothing unread, or a Host that does not say', async () => {
    vi.mocked(loadEvents).mockResolvedValue(page([1, 2, 3]));
    const { rerender } = render(<App session={unread(null)} />);
    await screen.findByText('Answer 3');
    lineIs('above');
    expect(button()).toBeNull();
    rerender(<App session={base} shown={false} />);
    rerender(<App session={base} />);
    lineIs('above');
    expect(button()).toBeNull();
    expect(looks.every(look => look.line === null)).toBe(true);
  });
});
