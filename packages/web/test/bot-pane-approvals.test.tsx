// v0.8.5: the Host says nothing to a bot's Activity when an approval of its own
// session comes or goes, so the open tab "Tasks" asks for it again. Else the
// pill would lead to a tab without the card, and an answered one would stay.
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView, PaNeedsYouItem } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';

let cards: PaNeedsYouItem[] = [];
let watching: PaBotActivityView['watching'] = [];
let memoryUpdatedAt: number | null = null;
let notes: string[] = [];
const activity = (): PaBotActivityView => ({ botId: 'inbox', activity: 'idle', counts: { working: 0, needsYou: cards.length, watching: 0 }, needsYou: cards,
  working: [], watching, done: [], memoryUpdatedAt, context: null });
const load = vi.fn((_url: string) => {});
vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith('/memory')) return Response.json({ files: notes.map(name => ({ path: `notes/${name}`, name, isDir: false, size: 1, modifiedAt: '2026-12-01T00:00:00Z' })) });
  if (!url.endsWith('/activity')) return new Response('{}', { status: 404 });
  load(url);
  return Response.json(activity());
});

const { LocaleProvider } = await import('../src/i18n/index.js');
const { BotPane } = await import('../src/botsv8/BotPane.js');
const { __resetBotsStoreForTests, refreshBotActivity } = await import('../src/bots/bots-store.js');
const { __resetPendingApprovals, upsertPendingApproval } = await import('../src/controllers/pending-approvals.js');

const card = (id: string): PaNeedsYouItem => ({ kind: 'approval', id, title: `run ${id}`, detail: '', options: [], at: 1, taskId: null, sessionId: 'inbox-session', interactionId: id });
const request = (id: string, status = 'pending', session = 'inbox-session') => act(async () => {
  upsertPendingApproval({ id, session_id: session, status, category: 'command', title: 'Bash', command: `run ${id}` } as never);
});

beforeEach(() => { cards = []; watching = []; memoryUpdatedAt = null; notes = []; load.mockClear(); __resetBotsStoreForTests(); __resetPendingApprovals(); });
afterEach(() => { __resetBotsStoreForTests(); });
afterAll(() => { vi.unstubAllGlobals(); });

describe('the open tab Tasks of a bot', () => {
  it('reads again when an approval of the bot’s own session comes and when it is answered, and only then', async () => {
    render(
      <LocaleProvider>
        <BotPane bot={{ id: 'inbox', name: 'Inbox', sessionId: 'inbox-session' } as unknown as BotView} detail={null} tab="task" openWorkerId={null}
                 onOpenWorker={vi.fn()} onOpenSession={vi.fn()} onOpenMemory={vi.fn()} />
      </LocaleProvider>,
    );
    await screen.findByTestId('botpane-empty');
    expect(load).toHaveBeenCalledTimes(1);
    cards = [card('a')];
    await request('a');
    expect(await screen.findByTestId('botpane-ask-a')).toBeInTheDocument();
    // A second one while the first waits.
    cards = [card('a'), card('b')];
    await request('b');
    expect(await screen.findByTestId('botpane-ask-b')).toBeInTheDocument();
    cards = [card('b')];
    await request('a', 'allowed');
    await waitFor(() => expect(screen.queryByTestId('botpane-ask-a')).toBeNull());
    expect(screen.getByTestId('botpane-ask-b')).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(4);
    await request('c', 'pending', 'another-session');
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('says in words when an automation runs that the Go Host names by its cron line', async () => {
    watching = [{ kind: 'automation', id: 'nightly', title: 'Nightly memory review', detail: '0 3 * * *', status: 'active', lastFiredAt: null, nextRunAt: null }];
    render(
      <LocaleProvider>
        <BotPane bot={{ id: 'inbox', name: 'Inbox', sessionId: 'inbox-session' } as unknown as BotView} detail={null} tab="plugin" openWorkerId={null}
                 onOpenWorker={vi.fn()} onOpenSession={vi.fn()} onOpenMemory={vi.fn()} />
      </LocaleProvider>,
    );
    expect(await screen.findByText(/Daily at 03:00/)).toBeInTheDocument();
    expect(screen.queryByText(/0 3 \* \* \*/)).toBeNull();
  });

  it('its tab Memory reads the files again when the Activity says that they changed', async () => {
    notes = ['one.md'];
    render(
      <LocaleProvider>
        <BotPane bot={{ id: 'inbox', name: 'Inbox', sessionId: 'inbox-session' } as unknown as BotView} detail={null} tab="memory" openWorkerId={null}
                 onOpenWorker={vi.fn()} onOpenSession={vi.fn()} onOpenMemory={vi.fn()} />
      </LocaleProvider>,
    );
    expect(await screen.findByText('one.md')).toBeInTheDocument();
    notes = ['one.md', 'two.md'];
    memoryUpdatedAt = 5;
    await act(() => refreshBotActivity('inbox'));
    expect(await screen.findByText('two.md')).toBeInTheDocument();
  });
});
