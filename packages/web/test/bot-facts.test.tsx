/**
 * A bot's facts on its tab "Memory" (v0.8.8): the list with its search, filters
 * and history, adding, correcting and forgetting. The Host is
 * fixtures/memory-claims-host.ts, held against a real one's recorded answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { Session } from '@gian/shared';
import { loadHostCapabilities, type MemoryClaim } from '../src/api.js';
import type { BotView } from '../src/bots/bots-client.js';
import { refreshBotActivity } from '../src/bots/bots-store.js';
import { BotPaneMemory } from '../src/botsv8/BotPaneMemory.js';
import { BotSideContent } from '../src/botsv8/BotSideContent.js';
import { dayField, dayWord, draftOf, draftProblem, earlierVersions, fileOf, saved, scopeWord, whereabouts } from '../src/botsv8/facts/facts.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { EN } from '../src/i18n/en.js';
import { runSaveFact } from '../src/operations/facts.js';
import { MenuProvider } from '../src/ui/index.js';
import { FactsHost, RECORDED } from './fixtures/memory-claims-host.js';
import { choose, optionsOf } from './select.js';

const FILES = ['MEMORY.md', 'notes/release.md', 'journal/2026-12-10.md'];
let host: FactsHost;
let asked: string[];
/** Answers wait while it is a promise. */
let hold: Promise<void> | null;
/** The next answer about facts is ready now and comes when this is over. */
let late: Promise<void> | null;
/** No question about facts is answered any more. */
let deaf: boolean;
let features: Record<string, unknown>;
let noFiles: boolean;
/** Today, in the year of the days below, which the page then leaves out. Only the date stands still. */
const TODAY = new Date(2026, 11, 15, 12);
const setToday = () => vi.useFakeTimers({ toFake: ['Date'], now: TODAY });

afterEach(() => { vi.useRealTimers(); });
beforeEach(() => {
  setToday();
  __resetFeedback();
  vi.clearAllMocks();
  let tick = Date.parse('2026-12-12T10:00:00Z');
  host = new FactsHost(['b1', 'b2'], () => new Date(tick += 1000));
  asked = [];
  hold = null;
  late = null;
  deaf = false;
  features = { memoryClaims: true };
  noFiles = false;
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input), method = init.method ?? 'GET';
    asked.push(`${method} ${path}`);
    if (path === '/api/capabilities') return Response.json({ features });
    if (noFiles && /\/memory$/.test(path)) return Response.json({ error: 'no folder' }, { status: 500 });
    if (/\/activity$/.test(path)) return Response.json({ activity: 'idle', memoryUpdatedAt: 1, needsYou: [], working: [], watching: [], done: [] });
    if (/\/memory$/.test(path)) return Response.json({ dir: '/m', files: FILES.map(one => ({ path: one, size: 1, modifiedAt: 1 })) });
    if (/\/memory\/file/.test(path)) return Response.json({ path: 'MEMORY.md', content: '# Demo', modifiedAt: 1 });
    if (hold) await hold;
    if (deaf && method === 'GET') throw new TypeError('Failed to fetch');
    init.signal?.throwIfAborted();
    const reply = host.answer(method, path, typeof init.body === 'string' ? JSON.parse(init.body) : null), wait = late;
    late = null;
    if (wait) await wait;
    if (reply === 'offline') throw new TypeError('Failed to fetch');
    return reply ? Response.json(reply.body, { status: reply.status }) : Response.json({ error: 'not found' }, { status: 404 });
  }));
});

const calls = { onOpen: vi.fn(), onOpenMessages: vi.fn(), onOpenSession: vi.fn(), onOpenMessage: vi.fn() };
let bump: () => void;
function Page({ botId = 'b1', activity = {} }: { botId?: string; activity?: object | null }) {
  const [changed, setChanged] = useState<object | null>(activity);
  bump = () => setChanged({});
  const { onOpen, ...rest } = calls;
  return (
    <LocaleProvider locale="en"><MenuProvider>
      <BotPaneMemory key={botId} botId={botId} updatedAt={1} onOpen={onOpen}
                     facts={{ changed, ownSessionId: 's-own', sessions: [{ id: 's-listed', name: 'Tidy the notes' } as Session], workers: [{ sessionId: 's-worker', title: 'Check the links' }], ...rest }} />
    </MenuProvider></LocaleProvider>
  );
}
const show = async () => { const view = render(<Page />); await screen.findByTestId('bot-facts-active').catch(() => null); await screen.findByTestId('memory-core'); return view; };
const rowsIn = (testId: string) => within(screen.getByTestId(testId)).queryAllByRole('listitem').map(row => row.querySelector('.ui-row-label')!.textContent);
const pastRows = () => ['bot-facts-superseded', 'bot-facts-forgotten'].flatMap(name => within(screen.getByTestId(name)).queryAllByRole('listitem'));
const open = (id: string) => { fireEvent.click(screen.getByTestId(`bot-fact-open-${id}`)); return screen.getByTestId(`bot-fact-${id}`); };
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
/** Does something right before the Host answers the n-th question from now, or answers that one so. */
const before = (nth: number, what: Parameters<typeof host.instead.set>[1]) => { host.instead.set('GET', nth > 1 ? () => before(nth - 1, what) : what); };
const lists = () => asked.filter(one => /^GET .*\/claims\?/.test(one));
const forgottenRows = () => within(screen.getByTestId('bot-facts-forgotten')).queryAllByRole('listitem');
const history = () => fireEvent.click(screen.getByRole('switch', { name: 'History' }));
/** Forgotten by somebody else, and the page is told. */
const forgetElsewhere = (id: string) => { host.answer('POST', `/api/pa/bots/b1/claims/${id}/forget`, {}); act(() => bump()); };
/** Everything that can be answered now has been. */
const settled = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const toasts = () => getSnapshot().toasts.map(one => one.message);

/** Three versions of one fact, and one of its own. */
const chain = () => {
  const one = host.add({ subject: 'Release day', scope: 'project:demo-app', kind: 'decision', content: 'It ships on Thursdays.', source_path: 'notes/release.md', effective_at: '2026-10-05T09:30:00.000000000Z' });
  const two = host.add({ subject: 'Release day', scope: 'project:demo-app', kind: 'decision', content: 'It ships on Fridays.', supersedes_claim_id: one.id, effective_at: '2026-11-02T09:30:00.123456789Z' });
  const three = host.add({ subject: 'Release week', scope: 'project:demo-app', kind: 'rule', content: 'It ships every second Friday.', supersedes_claim_id: two.id, effective_at: '2026-12-01T09:30:00.123456789Z' });
  const other = host.add({ subject: 'Language', kind: 'preference', content: 'Answers are in plain English.', effective_at: '2026-12-02T08:00:00.000000000Z' });
  return { one, two, three, other };
};

describe('The Host of these tests', () => {
  it('answers as a real one did, step after step', () => {
    const own = new FactsHost(['b1']);
    const tidy = (value: unknown) => JSON.parse(JSON.stringify(value), (key, one: unknown) => (/^(created|updated|known|forgotten)_at$/.test(key) || (key === 'effective_at' && String(one).startsWith(new Date().toISOString().slice(0, 10))) ? 'now' : one)) as unknown;
    let cursor = '';
    for (const { method, path, sent, status, body } of RECORDED.steps) {
      const reply = own.answer(method, `/api/pa/bots/b1/claims${path.replace('{cursor}', encodeURIComponent(cursor)).replace(/[{}]/g, '')}`, sent ?? null) as { body: { next_cursor?: string } };
      if (reply.body.next_cursor) { cursor = reply.body.next_cursor; reply.body.next_cursor = '{cursor}'; }
      expect({ method, path, sent, reply: tidy(reply) }).toEqual({ method, path, sent, reply: { status, body } });
    }
    expect(own.answer('GET', '/api/pa/bots/none/claims?status=active&limit=100', null)).toEqual(RECORDED.noBot);
  });
});

describe('The list', () => {
  it('shows above the files what the bot keeps, the newest first, each with what it is about', async () => {
    chain();
    await show();
    expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.', 'It ships every second Friday.']);
    const row = screen.getByTestId('bot-fact-c3');
    expect(row.querySelector('.ui-row-help')).toHaveTextContent('Release week · Project demo-app · Rule');
    expect(row).toHaveTextContent('Dec 1');
    expect(screen.getByRole('region', { name: 'Facts' }).compareDocumentPosition(screen.getByTestId('memory-core')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lists()).toEqual(['GET /api/pa/bots/b1/claims?status=active&limit=100']);
  });

  it('is not there on an older Host, which is asked nothing', async () => {
    features = { agentSwitch: true };
    // What the page read last counts until the next answer.
    await loadHostCapabilities();
    render(<Page />);
    await screen.findByTestId('memory-core');
    expect(screen.queryByTestId('bot-facts')).toBeNull();
    expect(lists()).toEqual([]);
  });

  it('says that there are none only once the Host has said so', async () => {
    let go = () => {};
    hold = new Promise(resolve => { go = resolve; });
    render(<Page />);
    expect(await screen.findByTestId('bot-facts-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-facts-none')).toBeNull();
    expect(screen.queryByTestId('bot-facts-search')).toBeNull();
    await act(async () => { go(); });
    expect(await screen.findByTestId('bot-facts-none')).toHaveTextContent('No facts yet.');
    expect(screen.queryByTestId('bot-facts-search')).toBeNull();
  });

  it('opens a row in its place: the whole sentence, its days, how sure the bot is', async () => {
    const long = `${'A long sentence about the demo app. '.repeat(20)}The end.`;
    host.add({ content: long, confidence: 0.7, effective_at: '2025-03-04T12:00:00.000000000Z' });
    await show();
    expect(screen.getByTestId('bot-fact-open-c1')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/The end\./)).toBeNull();
    const row = open('c1');
    expect(row).toHaveTextContent('The end.');
    expect(row).toHaveTextContent('Since Mar 4, 2025');
    expect(row).toHaveTextContent('noted Dec 12');
    expect(row).toHaveTextContent('70% sure');
    open('c1');
    expect(row).not.toHaveTextContent('The end.');
  });

  it('leads to its file, message and session where they can be opened', async () => {
    host.add({ content: 'One', source_path: './notes/release.md', source_msg_id: 'msg:m-1', source_session_id: 's-listed' });
    host.add({ content: 'Two', source_path: 'notes/gone.md', source_session_id: 's-hidden' });
    host.add({ content: 'Three', source_session_id: 's-own' });
    host.add({ content: 'Four', source_session_id: 's-worker' });
    await show();
    const one = within(open('c1'));
    fireEvent.click(one.getByRole('button', { name: 'notes/release.md' }));
    fireEvent.click(one.getByRole('button', { name: 'Message' }));
    fireEvent.click(one.getByRole('button', { name: 'Tidy the notes' }));
    expect(calls.onOpen).toHaveBeenCalledWith('notes/release.md');
    expect(calls.onOpenMessage).toHaveBeenCalledWith('m-1');
    expect(calls.onOpenSession).toHaveBeenCalledWith('s-listed');
    const two = open('c2');
    expect(within(two).queryByTestId('bot-fact-source-file')).toBeNull();
    expect(two).toHaveTextContent('notes/gone.md, not in the memory folder');
    expect(two).toHaveTextContent('a session that isn’t listed');
    fireEvent.click(within(open('c3')).getByRole('button', { name: 'The bot’s messages' }));
    expect(calls.onOpenMessages).toHaveBeenCalledOnce();
    fireEvent.click(within(open('c4')).getByRole('button', { name: 'Check the links' }));
    expect(calls.onOpenSession).toHaveBeenLastCalledWith('s-worker');
  });

  /** So many facts, "Fact 0" the oldest. */
  const many = (count: number) => { for (let n = 0; n < count; n += 1) host.add({ content: `Fact ${n}` }); };
  const more = () => fireEvent.click(screen.getByTestId('bot-facts-active-more-button'));

  it('says how many there are and loads on, page after page, with the first new one in focus', async () => {
    many(201);
    await show();
    expect(rowsIn('bot-facts-active')).toHaveLength(100);
    expect(screen.getByTestId('bot-facts-active-more')).toHaveTextContent('100 of 201');
    screen.getByTestId('bot-facts-active-more-button').focus();
    more();
    expect(screen.getByTestId('bot-facts-active-more-button')).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('bot-facts-active-more')).toHaveTextContent('200 of 201'));
    expect(document.activeElement).toHaveTextContent('Fact 100');
    more();
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(201));
    expect(rowsIn('bot-facts-active')).toEqual(Array.from({ length: 201 }, (_, n) => `Fact ${200 - n}`));
    expect(screen.queryByTestId('bot-facts-active-more')).toBeNull();
    // What was loaded stays when it is read again, and a search starts with its own first page.
    host.add({ content: 'From a turn' });
    act(() => bump());
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(202));
    type('bot-facts-search', 'fact');
    await waitFor(() => expect(screen.getByTestId('bot-facts-active-more')).toHaveTextContent('100 of 201'));
  });

  it('has nothing more to load after exactly a page', async () => {
    many(100);
    await show();
    expect(rowsIn('bot-facts-active')).toHaveLength(100);
    expect(screen.queryByTestId('bot-facts-active-more')).toBeNull();
  });

  it('shows no fact twice, and none that is gone, when one changes between two pages', async () => {
    many(150);
    await show();
    // c50 is the first of the second page; its correction comes before the first.
    before(2, () => host.add({ content: 'Corrected', supersedes_claim_id: 'c50' }));
    more();
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(150));
    expect(rowsIn('bot-facts-active')[0]).toBe('Corrected');
    expect(rowsIn('bot-facts-active')).not.toContain('Fact 49');
    expect(new Set(rowsIn('bot-facts-active'))).toHaveProperty('size', 150);
  });

  it('shows none as it was that is forgotten between two pages, also with more to come', async () => {
    many(250);
    await show();
    before(2, () => host.answer('POST', '/api/pa/bots/b1/claims/c250/forget', {}));
    more();
    await waitFor(() => expect(screen.getByTestId('bot-facts-active-more')).toHaveTextContent('200 of 249'));
    expect(rowsIn('bot-facts-active')[0]).toBe('Fact 248');
  });

  it('keeps apart by ID what a search sends twice because its order moved', async () => {
    many(150);
    await show();
    // c61 is in the first page already.
    before(2, { status: 200, body: { claims: [host.claims[60]!, host.claims[20]!], total: 150, next_cursor: 'y' } });
    more();
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(101));
    expect(screen.getAllByTestId('bot-fact-c61')).toHaveLength(1);
  });

  it('starts again from the first page, and says nothing, when the Host no longer knows the place', async () => {
    many(150);
    await show();
    before(2, { status: 400, body: { code: 'invalid_argument', error: 'invalid cursor version' } });
    const sofar = lists().length;
    more();
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(150));
    expect(lists().slice(sofar).map(one => one.includes('cursor='))).toEqual([false, true, false, true]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the pages it has, with the reason, when the next one doesn’t come', async () => {
    many(150);
    await show();
    before(2, 'offline');
    more();
    expect(await screen.findByRole('alert')).toHaveTextContent('These are from before.');
    expect(rowsIn('bot-facts-active')).toHaveLength(100);
    more();
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(150));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('leaves the focus where somebody has put it meanwhile', async () => {
    many(150);
    await show();
    let go = () => {};
    hold = new Promise(resolve => { go = resolve; });
    screen.getByTestId('bot-facts-active-more-button').focus();
    more();
    screen.getByTestId('bot-facts-search').focus();
    hold = null;
    await act(async () => { go(); });
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(150));
    expect(document.activeElement).toBe(screen.getByTestId('bot-facts-search'));
  });

  it('never puts a late page of an earlier search under the next one', async () => {
    many(150);
    host.add({ content: 'Only this one' });
    await show();
    let go = () => {};
    hold = new Promise(resolve => { go = resolve; });
    more();
    hold = null;
    type('bot-facts-search', 'only');
    expect(screen.queryByTestId('bot-facts-active-more')).toBeNull();
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Only this one']));
    await act(async () => { go(); });
    expect(rowsIn('bot-facts-active')).toEqual(['Only this one']);
    expect(screen.queryByTestId('bot-facts-active-more')).toBeNull();
  });

  it('reads again when the bot did something and when the window comes to the front, and not by itself', async () => {
    // Before the page is there, so that a timer of its own would be one of these.
    vi.useRealTimers();
    vi.useFakeTimers({ now: TODAY });
    render(<Page />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(lists()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(lists()).toHaveLength(1);
    vi.useRealTimers();
    setToday();
    host.add({ content: 'From a turn' });
    act(() => bump());
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['From a turn']));
    vi.mocked(document.hasFocus).mockReturnValue(false);
    fireEvent(window, new Event('blur'));
    host.add({ content: 'Nobody told' });
    await act(async () => { await Promise.resolve(); });
    expect(rowsIn('bot-facts-active')).toEqual(['From a turn']);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Nobody told', 'From a turn']));
  });

  it('reads again in the background too, so nothing that was forgotten stays in a window beside this one', async () => {
    chain();
    await show();
    vi.mocked(document.hasFocus).mockReturnValue(false);
    fireEvent(window, new Event('blur'));
    forgetElsewhere('c3');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']));
  });

  it('asks once when the bot’s Activity comes after the facts', async () => {
    host.add({ content: 'One' });
    render(<Page activity={null} />);
    await screen.findByText('One');
    await act(async () => { bump(); await Promise.resolve(); });
    expect(lists()).toHaveLength(1);
  });

  it('keeps what it showed when it can’t be read again, and says so', async () => {
    host.add({ content: 'Still here' });
    await show();
    host.instead.set('GET', { status: 500, body: { error: 'internal' } });
    act(() => bump());
    expect(await screen.findByRole('alert')).toHaveTextContent('These are from before.');
    expect(rowsIn('bot-facts-active')).toEqual(['Still here']);
    fireEvent.click(screen.getByTestId('bot-facts-again'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('says when it can’t be read at all, and is there when the files are not', async () => {
    host.instead.set('GET', 'offline');
    render(<Page />);
    expect(await screen.findByTestId('bot-facts-failed')).toHaveTextContent('The facts can’t be read right now.Gian can’t be reached right now.');
    expect(screen.queryByTestId('bot-facts-none')).toBeNull();
    noFiles = true;
    host.add({ content: 'One' });
    render(<Page botId="b1" />);
    expect(await screen.findByText('One')).toBeInTheDocument();
    expect(screen.queryByTestId('memory-core')).toBeInTheDocument();
  });

  it('counts a fact once that was replaced between two answers', async () => {
    chain();
    await show();
    // The first question is for those that count, the second for the replaced ones.
    before(2, () => host.add({ content: 'It ships on Mondays.', supersedes_claim_id: 'c3' }));
    fireEvent.click(screen.getByRole('switch', { name: 'History' }));
    await waitFor(() => expect(pastRows()).toHaveLength(3));
    expect(screen.getAllByTestId('bot-fact-c3')).toHaveLength(1);
  });

  it('asks once more when something changed while it was asking', async () => {
    await show();
    let go = () => {};
    hold = new Promise(resolve => { go = resolve; });
    act(() => bump());
    const sofar = lists().length;
    act(() => { bump(); });
    act(() => { bump(); });
    expect(lists()).toHaveLength(sofar);
    hold = null;
    await act(async () => { go(); });
    await waitFor(() => expect(lists()).toHaveLength(sofar + 1));
  });

  it('gets what it needs from the bot’s page: its session, its Workers, the way to a message, its Activity', async () => {
    host.add({ content: 'One', source_msg_id: 'm-1', source_session_id: 's-own' });
    host.add({ content: 'Two', source_session_id: 's-worker' });
    const actions = { openMessage: vi.fn(), openSession: vi.fn(), openMemory: vi.fn() }, onOpenMessages = vi.fn();
    const props = { tab: 'memory', bot: { id: 'b1', name: 'Demo', sessionId: 's-own' } as BotView, detail: { workers: [{ sessionId: 's-worker', title: 'Check the links' }] }, sessions: [], workspaces: [], agents: [], actions, onOpenMessages };
    render(<LocaleProvider locale="en"><MenuProvider><BotSideContent {...props as unknown as Parameters<typeof BotSideContent>[0]} /></MenuProvider></LocaleProvider>);
    await screen.findByText('One');
    const one = within(open('c1'));
    fireEvent.click(one.getByRole('button', { name: 'Message' }));
    fireEvent.click(one.getByRole('button', { name: 'The bot’s messages' }));
    fireEvent.click(within(open('c2')).getByRole('button', { name: 'Check the links' }));
    expect(actions.openMessage).toHaveBeenCalledWith('m-1');
    expect(onOpenMessages).toHaveBeenCalledOnce();
    expect(actions.openSession).toHaveBeenCalledWith('s-worker');
    // Its Activity, read again after a turn, has the facts read again.
    host.add({ content: 'From a turn' });
    await act(async () => { await refreshBotActivity('b1'); });
    expect(await screen.findByText('From a turn')).toBeInTheDocument();
  });
});

describe('Search, filters and history', () => {
  it('asks the Host for words, kind and scope', async () => {
    chain();
    host.add({ subject: 'Tone', scope: 'channel:c-1', content: 'Short answers here.', effective_at: '2026-09-01T00:00:00.000000000Z' });
    await show();
    type('bot-facts-search', 'friday');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['It ships every second Friday.']));
    type('bot-facts-search', 'frid');
    expect(await screen.findByText('No fact has these words. The search looks for whole words.')).toBeInTheDocument();
    type('bot-facts-search', '');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(3));
    choose(screen.getByTestId('bot-facts-kind'), 'preference');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']));
    choose(screen.getByTestId('bot-facts-scope'), 'project:demo-app');
    expect(await screen.findByText('No fact matches these filters.')).toBeInTheDocument();
    // The scopes seen before are still offered.
    expect(optionsOf(screen.getByTestId('bot-facts-scope')).map(one => one.label)).toEqual(['Any place', 'Everywhere', 'Channel c-1', 'Project demo-app']);
    expect(lists().at(-1)).toBe('GET /api/pa/bots/b1/claims?status=active&limit=100&kind=preference&scope=project%3Ademo-app');
  });

  it('goes on offering a place from beyond the first page', async () => {
    for (let n = 0; n < 101; n += 1) host.add({ content: `Fact ${n}` });
    host.add({ scope: 'project:attic', content: 'The attic is empty.', effective_at: '2026-01-01T00:00:00.000000000Z' });
    await show();
    type('bot-facts-search', 'attic');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['The attic is empty.']));
    type('bot-facts-search', '');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(100));
    expect(optionsOf(screen.getByTestId('bot-facts-scope')).map(one => one.label)).toEqual(['Any place', 'Everywhere', 'Project attic']);
  });

  it('never says "none" for words the Host hasn’t answered yet', async () => {
    chain();
    await show();
    let go = () => {};
    hold = new Promise(resolve => { go = resolve; });
    type('bot-facts-search', 'nothing');
    await waitFor(() => expect(lists().at(-1)).toContain('q=nothing'));
    expect(screen.queryByTestId('bot-facts-none')).toBeNull();
    expect(rowsIn('bot-facts-active')).toHaveLength(2);
    await act(async () => { go(); });
    expect(await screen.findByTestId('bot-facts-none')).toBeInTheDocument();
    hold = new Promise(resolve => { go = resolve; });
    type('bot-facts-search', 'friday');
    expect(screen.queryByTestId('bot-facts-none')).toBeNull();
    await act(async () => { go(); });
    await waitFor(() => expect(rowsIn('bot-facts-active')).toHaveLength(1));
  });

  it('shows the last words’ answer when an earlier one comes late', async () => {
    chain();
    await show();
    let go = () => {};
    hold = new Promise(resolve => { go = resolve; });
    type('bot-facts-search', 'friday');
    await waitFor(() => expect(lists().at(-1)).toContain('q=friday'));
    hold = null;
    type('bot-facts-search', 'english');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']));
    await act(async () => { go(); });
    expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']);
    // And one that was on its way already, so that nothing could call it off.
    late = new Promise(resolve => { go = resolve; });
    type('bot-facts-search', 'friday');
    await waitFor(() => expect(late).toBeNull());
    type('bot-facts-search', 'english');
    await waitFor(() => expect(lists().at(-1)).toContain('q=english'));
    await settled();
    await act(async () => { go(); });
    await settled();
    expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']);
  });

  it('shows replaced and forgotten ones after the others, each with the word, and nothing to change', async () => {
    chain();
    host.answer('POST', `/api/pa/bots/b1/claims/${host.add({ content: 'Forgotten words' }).id}/forget`, {});
    await show();
    history();
    await waitFor(() => expect(pastRows().map(row => row.querySelector('.ui-open-end')!.textContent)).toEqual(['ReplacedNov 2', 'ReplacedOct 5', 'Dec 12']));
    expect(rowsIn('bot-facts-active')).toHaveLength(2);
    const old = open('c2');
    expect(old).toHaveTextContent('replaced Dec 12');
    expect(within(old).queryByText('Correct…')).toBeNull();
    expect(within(old).queryByText('Forget')).toBeNull();
    type('bot-facts-search', 'nothing');
    expect(await screen.findByTestId('bot-facts-no-past')).toHaveTextContent('Nothing in the history matches.');
  });

  it('leaves the replaced ones in the Host’s order, by the day they were true from', async () => {
    for (const [content, day] of [['The older', '2026-10-05'], ['The newer', '2026-11-02']]) host.add({ content: content!, effective_at: `${day}T09:30:00.000000000Z` });
    for (const id of ['c2', 'c1']) host.add({ content: `After ${id}`, supersedes_claim_id: id });
    await show();
    history();
    await waitFor(() => expect(rowsIn('bot-facts-superseded')).toEqual(['The newer', 'The older']));
  });

  it('has one line for each forgotten one, with the day and nothing else, the last one first', async () => {
    const days = ['2026-11-20T10:00:00Z', '2025-12-30T10:00:00Z', '2026-12-09T10:00:00Z'];
    days.forEach((day, n) => {
      const { id } = host.add({ subject: 'Secret', kind: 'rule', scope: 'person:p-1', content: `Words ${n}`, confidence: 0.4, source_path: 'notes/release.md', effective_at: `2026-0${n + 1}-01T00:00:00.000000000Z` });
      host.now = () => new Date(day);
      host.answer('POST', `/api/pa/bots/b1/claims/${id}/forget`, {});
    });
    await show();
    // Nothing is left to look for.
    expect(screen.queryByTestId('bot-facts-search')).toBeNull();
    history();
    await waitFor(() => expect(forgottenRows().map(row => row.textContent)).toEqual(['ForgottenDec 9', 'ForgottenNov 20', 'ForgottenDec 30, 2025']));
    expect(within(screen.getByTestId('bot-facts-forgotten')).queryAllByRole('button')).toEqual([]);
  });

  it('has the forgotten ones only without a filter: they have no words, kind and place any more', async () => {
    chain();
    host.answer('POST', `/api/pa/bots/b1/claims/${host.add({ content: 'Forgotten words' }).id}/forget`, {});
    host.add({ scope: 'project:demo-app', kind: 'fact', content: 'The demo has a dark mode.' });
    await show();
    history();
    await waitFor(() => expect(pastRows()).toHaveLength(3));
    for (const [filter, value, all] of [['bot-facts-kind', 'fact', ''], ['bot-facts-scope', 'global', '']] as const) {
      choose(screen.getByTestId(filter), value);
      expect(await screen.findByTestId('bot-facts-no-past')).toHaveTextContent('Nothing in the history matches.');
      expect(screen.queryByTestId('bot-facts-forgotten')).toBeNull();
      choose(screen.getByTestId(filter), all);
      await waitFor(() => expect(forgottenRows()).toHaveLength(1));
    }
    type('bot-facts-search', 'forgotten');
    expect(await screen.findByTestId('bot-facts-no-past')).toBeInTheDocument();
    expect(asked.filter(one => one.includes('status=forgotten') && /[?&](q|kind|scope)=/.test(one))).toEqual([]);
  });

  it('makes no place of what the Host puts in the place of a forgotten one', async () => {
    host.add({ scope: 'project:demo-app', content: 'The demo has a dark mode.' });
    host.answer('POST', `/api/pa/bots/b1/claims/${host.add({ scope: 'person:p-1', content: 'Forgotten words' }).id}/forget`, {});
    await show();
    history();
    await waitFor(() => expect(forgottenRows()).toHaveLength(1));
    expect(optionsOf(screen.getByTestId('bot-facts-scope')).map(one => one.label)).toEqual(['Any place', 'Project demo-app']);
  });

  it('keeps the focus in the list when the last of the forgotten ones are loaded', async () => {
    for (let n = 0; n < 101; n += 1) host.answer('POST', `/api/pa/bots/b1/claims/${host.add({ content: `v${n}` }).id}/forget`, {});
    await show();
    history();
    const more = await screen.findByTestId('bot-facts-forgotten-more-button');
    more.focus();
    fireEvent.click(more);
    await waitFor(() => expect(forgottenRows()).toHaveLength(101));
    expect(screen.queryByTestId('bot-facts-forgotten-more-button')).toBeNull();
    expect(screen.getByTestId('bot-facts-forgotten')).toHaveFocus();
  });

  it('asks for the history apart, so 100 facts leave room for it', async () => {
    chain();
    for (let n = 0; n < 100; n += 1) host.add({ content: `Fact ${n}` });
    await show();
    fireEvent.click(screen.getByRole('switch', { name: 'History' }));
    await waitFor(() => expect(pastRows()).toHaveLength(2));
  });

  it('loads on in the history, the replaced and the forgotten ones each by themselves', async () => {
    let last = host.add({ content: 'v0' });
    for (let n = 1; n <= 101; n += 1) last = host.add({ content: `v${n}`, supersedes_claim_id: last.id });
    host.answer('POST', `/api/pa/bots/b1/claims/${host.add({ content: 'Forgotten words' }).id}/forget`, {});
    await show();
    fireEvent.click(screen.getByRole('switch', { name: 'History' }));
    expect(await screen.findByTestId('bot-facts-superseded-more')).toHaveTextContent('100 of 101');
    expect(rowsIn('bot-facts-forgotten')).toEqual(['Forgotten']);
    fireEvent.click(screen.getByTestId('bot-facts-superseded-more-button'));
    await waitFor(() => expect(rowsIn('bot-facts-superseded')).toHaveLength(101));
    expect(rowsIn('bot-facts-superseded').at(-1)).toBe('v0');
    expect(rowsIn('bot-facts-active')).toEqual(['v101']);
  });
});

describe('Adding and correcting', () => {
  it('adds one: everywhere, a fact, from now, unless it says otherwise', async () => {
    await show();
    fireEvent.click(await screen.findByTestId('bot-facts-add'));
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    expect(screen.getByTestId('bot-fact-wrong')).toHaveTextContent('Say what the bot should know.');
    expect(document.activeElement).toBe(screen.getByTestId('bot-fact-content'));
    type('bot-fact-content', '  The demo app is written in Go.  ');
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    expect(screen.getByTestId('bot-fact-wrong')).toHaveTextContent('Say what it is about.');
    expect(document.activeElement).toBe(screen.getByTestId('bot-fact-subject'));
    type('bot-fact-subject', 'Language');
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['The demo app is written in Go.']));
    expect(host.sent('POST')).toEqual([{ subject: 'Language', scope: 'global', kind: 'fact', content: 'The demo app is written in Go.' }]);
    expect(screen.queryByTestId('bot-fact-dialog')).toBeNull();
  });

  it('corrects one: the old words are there, and only what was touched changes', async () => {
    const { three } = chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('It ships every second Friday.');
    expect(screen.getByTestId('bot-fact-since')).toHaveValue('2026-12-01');
    type('bot-fact-content', 'It ships every third Friday.');
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.', 'It ships every third Friday.']));
    expect(host.sent('POST')).toEqual([{ subject: 'Release week', scope: 'project:demo-app', kind: 'rule', content: 'It ships every third Friday.', effective_at: three.effective_at, supersedes_claim_id: 'c3' }]);
  });

  it('says that what the bot was not certain of counts as certain once it is saved', async () => {
    host.add({ content: 'One', confidence: 0.7 });
    host.add({ content: 'Two' });
    await show();
    fireEvent.click(within(open('c2')).getByText('Correct…'));
    expect(screen.queryByText(EN['bots8.facts.nowSure']!)).toBeNull();
    fireEvent.click(screen.getByTestId('bot-fact-cancel'));
    fireEvent.click(within(open('c1')).getByText('Correct…'));
    expect(screen.getByText(EN['bots8.facts.nowSure']!)).toBeInTheDocument();
  });

  it('asks before typed words are thrown away', async () => {
    await show();
    fireEvent.click(screen.getByTestId('bot-facts-add'));
    type('bot-fact-content', 'My words');
    fireEvent.keyDown(screen.getByTestId('bot-fact-content'), { key: 'Escape' });
    expect(await screen.findByTestId('dialog-discard')).toBeInTheDocument();
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('My words');
  });

  it('sends nothing when nothing was changed', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    expect(screen.queryByTestId('bot-fact-dialog')).toBeNull();
    expect(host.sent('POST')).toEqual([]);
  });

  it('keeps the words when it was corrected meanwhile, shows the new one, and replaces that one next', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    type('bot-fact-content', 'My words');
    host.add({ subject: 'Another subject', content: 'It ships on Mondays.', supersedes_claim_id: 'c3' });
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    expect(await screen.findByTestId('bot-fact-news')).toHaveTextContent('This fact was changed meanwhile, and your words are not saved yet. Save again to replace what it says now:It ships on Mondays.');
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('My words');
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    await waitFor(() => expect(screen.queryByTestId('bot-fact-dialog')).toBeNull());
    expect((host.sent('POST').at(-1) as MemoryClaim).supersedes_claim_id).toBe('c5');
    expect(rowsIn('bot-facts-active')).toContain('My words');
  });

  it('offers to add the words as new when it was forgotten meanwhile', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    type('bot-fact-content', 'My words');
    host.answer('POST', '/api/pa/bots/b1/claims/c1/forget', {});
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    expect(await screen.findByTestId('bot-fact-news')).toHaveTextContent('This fact was forgotten meanwhile, and its words are erased. What stands here is not saved yet. You can add it as a new fact.');
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('My words');
    fireEvent.click(screen.getByRole('button', { name: 'Add as new' }));
    await waitFor(() => expect(screen.queryByTestId('bot-fact-dialog')).toBeNull());
    expect(host.sent('POST').at(-1)).not.toHaveProperty('supersedes_claim_id');
  });

  it('says it at once when it is forgotten somewhere else while somebody types, and keeps what is typed', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    type('bot-fact-content', 'My words');
    forgetElsewhere('c3');
    expect(await screen.findByTestId('bot-fact-news')).toHaveTextContent('This fact was forgotten meanwhile, and its words are erased.');
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('My words');
    expect(host.sent('POST').filter(one => 'content' in (one as object))).toEqual([]);
    // It is known now: when something else changes, only the list is read.
    await settled();
    const sofar = lists().length;
    act(() => bump());
    await settled();
    expect(lists()).toHaveLength(sofar + 1);
    fireEvent.click(screen.getByRole('button', { name: 'Add as new' }));
    await waitFor(() => expect(rowsIn('bot-facts-active')).toContain('My words'));
    expect(host.sent('POST').at(-1)).not.toHaveProperty('supersedes_claim_id');
  });

  it('closes the form nobody typed in when its fact is forgotten somewhere else', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('It ships every second Friday.');
    forgetElsewhere('c3');
    await waitFor(() => expect(screen.queryByTestId('bot-fact-dialog')).toBeNull());
    expect(toasts()).toEqual(['This fact was forgotten meanwhile.']);
    expect(document.body.innerHTML).not.toContain('every second Friday');
  });

  it('leaves the form as it is when its fact was only corrected, or isn’t on the page', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    const first = lists().length;
    act(() => bump());
    await settled();
    expect(lists()).toHaveLength(first + 1);
    for (let n = 0; n < 101; n += 1) host.add({ content: `Fact ${n}` });
    act(() => bump());
    await waitFor(() => expect(rowsIn('bot-facts-active')).not.toContain('It ships every second Friday.'));
    host.add({ content: 'It ships on Mondays.', supersedes_claim_id: 'c3' });
    const sofar = lists().length;
    act(() => bump());
    // The list, then twice two questions for what became of it.
    await waitFor(() => expect(lists().length).toBeGreaterThanOrEqual(sofar + 5));
    await settled();
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('It ships every second Friday.');
    expect(screen.queryByTestId('bot-fact-news')).toBeNull();
    expect(toasts()).toEqual([]);
  });

  it.each([
    ['offline' as const, 'Gian can’t be reached right now.'],
    [{ status: 500, body: { error: 'store: claim "c3" table is away' } }, 'Something went wrong in Gian (500).'],
    [{ status: 404, body: { error: 'bot not found' } }, 'The bot or this fact is no longer there.'],
    [{ status: 400, body: { error: 'subject must be 1..256 characters' } }, 'Gian didn’t take it: subject must be 1..256 characters.'],
  ])('keeps the words when saving fails (%j)', async (reply, words) => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Correct…'));
    type('bot-fact-content', 'My words');
    host.instead.set('POST', reply);
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    expect(await screen.findByTestId('bot-fact-error')).toHaveTextContent(words);
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('My words');
    expect(screen.queryByTestId('bot-fact-news')).toBeNull();
  });
});

describe('Forgetting', () => {
  it('can’t be pressed before what goes is known, and shows the version that came meanwhile', async () => {
    chain();
    await show();
    const row = open('c3');
    host.add({ subject: 'Another subject', content: 'It ships on Mondays.', supersedes_claim_id: 'c3' });
    let go = () => {};
    hold = new Promise(resolve => { go = resolve; });
    fireEvent.click(within(row).getByText('Forget'));
    expect(screen.getByTestId('bot-fact-forget-ok')).toBeDisabled();
    await act(async () => { go(); });
    expect(await screen.findByTestId('bot-fact-forget-changed')).toBeInTheDocument();
    expect(screen.getByTestId('bot-fact-forget-what')).toHaveTextContent('It ships on Mondays.Its earlier versions go with it:It ships every second Friday.');
  });

  it('finds the newest version and the oldest one among hundreds, whatever they are about', async () => {
    chain();
    await show();
    const row = open('c3');
    for (let n = 0; n < 250; n += 1) host.add({ content: `Fact ${n}`, effective_at: '2026-12-20T00:00:00.000000000Z' });
    host.add({ subject: 'Another subject', content: 'It ships on Mondays.', supersedes_claim_id: 'c3', effective_at: '2026-01-01T00:00:00.000000000Z' });
    fireEvent.click(within(row).getByText('Forget'));
    expect(await screen.findByTestId('bot-fact-forget-what')).toHaveTextContent('It ships on Mondays.Its earlier versions go with it:It ships every second Friday.It ships on Fridays.It ships on Thursdays.');
  });

  it('says so when it is changed again just then, here and when correcting, and sends nothing', async () => {
    chain();
    await show();
    const row = open('c3');
    host.add({ content: 'It ships on Mondays.', supersedes_claim_id: 'c3' });
    // The Host answers what was replaced, then the fact changes, then it answers what counts.
    const crossed = (nth: number, content: string) => before(nth, () => {
      const claims = host.claims.filter(claim => claim.status === 'superseded').map(claim => ({ ...claim }));
      host.instead.set('GET', { status: 200, body: { claims, total: claims.length } });
      host.add({ content, supersedes_claim_id: host.claims.at(-1)!.id });
    });
    crossed(3, 'It ships on Tuesdays.');
    fireEvent.click(within(row).getByText('Forget'));
    expect(await screen.findByTestId('bot-fact-forget-error')).toHaveTextContent('This fact was changed again just now.');
    expect(screen.getByTestId('bot-fact-forget-ok')).toBeDisabled();
    fireEvent.click(screen.getByTestId('bot-fact-forget-cancel'));
    fireEvent.click(within(row).getByText('Correct…'));
    type('bot-fact-content', 'My words');
    // The list is read again first.
    crossed(4, 'It ships on Wednesdays.');
    fireEvent.click(screen.getByTestId('bot-fact-save'));
    expect(await screen.findByTestId('bot-fact-error')).toHaveTextContent('This fact was changed again just now.');
    expect(screen.getByTestId('bot-fact-content')).toHaveValue('My words');
    expect(host.sent('POST')).toHaveLength(1);
    expect(host.claims.map(claim => claim.content)).not.toContain('My words');
  });

  it('names what goes, takes the whole chain, and shows the files that may still say it', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Forget'));
    const dialog = await screen.findByRole('alertdialog', { name: 'Forget this fact?' });
    expect(dialog).toHaveTextContent('Its words are erased for good, and those of its earlier versions. This can’t be undone. The history keeps only the date. Files and messages that say the same stay as they are.');
    await waitFor(() => expect(within(dialog).getByTestId('bot-fact-forget-what')).toHaveTextContent('It ships every second Friday.Its earlier versions go with it:It ships on Fridays.It ships on Thursdays.'));
    expect(host.sent('POST')).toEqual([]);
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    const after = await screen.findByTestId('bot-fact-forgotten');
    expect(after).toHaveTextContent('All 3 versions of the fact are forgotten.');
    // It stays when the facts have been read again: nobody else has forgotten it.
    await settled();
    expect(after).toBeInTheDocument();
    expect(toasts()).toEqual([]);
    expect(after).toHaveTextContent('which may still say it. Gian hasn’t changed them.');
    fireEvent.click(within(after).getByRole('button', { name: 'notes/release.md' }));
    expect(calls.onOpen).toHaveBeenLastCalledWith('notes/release.md');
    expect(screen.queryByTestId('bot-fact-forgotten')).toBeNull();
    expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']);
  });

  /** Somebody's name is in every part of it, and in nothing else of the page. */
  const aboutAda = () => {
    host.add({ content: 'Answers are in plain English.' });
    const { id } = host.add({ subject: 'Ada', scope: 'person:ada', kind: 'rule', content: 'Ada has the blue badge.', source_path: 'people/ada.md', source_session_id: 's-ada' });
    return host.add({ subject: 'Badge of Ada', scope: 'person:ada', content: 'Ada has the red badge.', supersedes_claim_id: id }).id;
  };
  const words = () => /ada|badge/i.exec(document.documentElement.outerHTML + [...document.querySelectorAll('input, textarea')].map(one => (one as HTMLInputElement).value).join() + toasts().join());

  it('leaves none of its words on the page, also when the facts can’t be read again', async () => {
    const id = aboutAda();
    await show();
    history();
    await waitFor(() => expect(pastRows()).toHaveLength(1));
    choose(screen.getByTestId('bot-facts-scope'), 'person:ada');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Ada has the red badge.']));
    open('c2');
    fireEvent.click(within(open(id)).getByText('Forget'));
    await waitFor(() => expect(screen.getByTestId('bot-fact-forget-ok')).toBeEnabled());
    host.instead.set('POST/forget', () => { deaf = true; });
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    // The one place where its file still stands: this is what the dialog is for.
    expect(await screen.findByTestId('bot-fact-forgotten')).toHaveTextContent('people/ada.md');
    fireEvent.click(screen.getByTestId('bot-fact-done'));
    expect(await screen.findByTestId('bot-facts-failed')).toBeInTheDocument();
    expect(words()).toBeNull();
    // The place it was about is no longer a filter.
    expect(screen.getByTestId('bot-facts-scope')).toHaveTextContent('Any place');
    expect(optionsOf(screen.getByTestId('bot-facts-scope')).map(option => option.label)).toEqual(['Any place', 'Everywhere']);
    deaf = false;
    fireEvent.click(screen.getByTestId('bot-facts-again'));
    await waitFor(() => expect(forgottenRows().map(row => row.textContent)).toEqual(['ForgottenDec 12', 'ForgottenDec 12']));
    expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']);
    expect(words()).toBeNull();
  });

  it('counts it no more, also when the facts can’t be read again', async () => {
    for (let n = 0; n < 150; n += 1) host.add({ content: `Fact ${n}` });
    await show();
    fireEvent.click(within(open('c150')).getByText('Forget'));
    await waitFor(() => expect(screen.getByTestId('bot-fact-forget-ok')).toBeEnabled());
    expect(screen.getByTestId('bot-facts-active-more')).toHaveTextContent('100 of 150');
    host.instead.set('POST/forget', () => { deaf = true; });
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    await waitFor(() => expect(screen.getByTestId('bot-facts-active-more')).toHaveTextContent('99 of 149'));
  });

  it('leaves the search there, to be cleared, when the only fact was found with it', async () => {
    host.add({ content: 'The demo has a dark mode.' });
    await show();
    type('bot-facts-search', 'dark');
    await waitFor(() => expect(lists().at(-1)).toContain('q=dark'));
    await settled();
    fireEvent.click(within(open('c1')).getByText('Forget'));
    await waitFor(() => expect(screen.getByTestId('bot-fact-forget-ok')).toBeEnabled());
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    expect(await screen.findByText('No fact has these words. The search looks for whole words.')).toBeInTheDocument();
    expect(screen.getByTestId('bot-facts-search')).toHaveValue('dark');
    type('bot-facts-search', '');
    await waitFor(() => expect(screen.queryByTestId('bot-facts-search')).toBeNull());
  });

  it('doesn’t show it again when an answer from before comes late', async () => {
    const id = aboutAda();
    await show();
    const row = open(id);
    let go = () => {};
    late = new Promise(resolve => { go = resolve; });
    act(() => bump());
    await waitFor(() => expect(late).toBeNull());
    fireEvent.click(within(row).getByText('Forget'));
    await waitFor(() => expect(screen.getByTestId('bot-fact-forget-ok')).toBeEnabled());
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    fireEvent.click(await screen.findByTestId('bot-fact-done'));
    expect(words()).toBeNull();
    // From now on nothing is answered but this.
    deaf = true;
    await act(async () => { go(); });
    expect(await screen.findByTestId('bot-facts-failed')).toBeInTheDocument();
    expect(words()).toBeNull();
  });

  it('takes the name of its place out of the filter when it was forgotten somewhere else', async () => {
    const id = aboutAda();
    await show();
    choose(screen.getByTestId('bot-facts-scope'), 'person:ada');
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Ada has the red badge.']));
    forgetElsewhere(id);
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']));
    expect(words()).toBeNull();
  });

  it('closes the question when somebody else forgets it meanwhile', async () => {
    const id = aboutAda();
    await show();
    fireEvent.click(within(open(id)).getByText('Forget'));
    await waitFor(() => expect(screen.getByTestId('bot-fact-forget-ok')).toBeEnabled());
    forgetElsewhere(id);
    await waitFor(() => expect(screen.queryByTestId('bot-fact-forget-dialog')).toBeNull());
    expect(toasts()).toEqual(['This fact was forgotten meanwhile.']);
    expect(words()).toBeNull();
  });

  it('says it in a toast when no file is behind it', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c4')).getByText('Forget'));
    await waitFor(() => expect(screen.getByTestId('bot-fact-forget-ok')).toBeEnabled());
    expect(screen.queryByText('Its earlier versions go with it:')).toBeNull();
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    await waitFor(() => expect(toasts()).toEqual(['The fact is forgotten.']));
    expect(screen.queryByTestId('bot-fact-forget-dialog')).toBeNull();
  });

  it('asks again when the fact was changed between the question and the answer', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Forget'));
    await screen.findByTestId('bot-fact-forget-what');
    host.add({ subject: 'Release week', scope: 'project:demo-app', content: 'It ships on Mondays.', supersedes_claim_id: 'c3' });
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    expect(await screen.findByTestId('bot-fact-forget-changed')).toHaveTextContent('This fact was changed meanwhile. This is what goes now:');
    expect(screen.getByTestId('bot-fact-forget-what')).toHaveTextContent('It ships on Mondays.');
    expect(host.sent('POST')).toEqual([]);
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    await screen.findByTestId('bot-fact-forgotten');
    expect(host.claims.filter(claim => claim.status === 'forgotten')).toHaveLength(4);
  });

  it('says so when it was forgotten already', async () => {
    chain();
    await show();
    const row = open('c3');
    host.answer('POST', '/api/pa/bots/b1/claims/c3/forget', {});
    fireEvent.click(within(row).getByText('Forget'));
    await waitFor(() => expect(toasts()).toEqual(['This fact was forgotten meanwhile.']));
    await waitFor(() => expect(rowsIn('bot-facts-active')).toEqual(['Answers are in plain English.']));
    expect(screen.queryByTestId('bot-fact-forget-dialog')).toBeNull();
  });

  it('stays open with the reason when the Host can’t do it', async () => {
    chain();
    await show();
    fireEvent.click(within(open('c3')).getByText('Forget'));
    await screen.findByTestId('bot-fact-forget-what');
    host.instead.set('POST/forget', 'offline');
    fireEvent.click(screen.getByTestId('bot-fact-forget-ok'));
    expect(await screen.findByTestId('bot-fact-forget-error')).toHaveTextContent('Gian can’t be reached right now.');
    expect(rowsIn('bot-facts-active')).toHaveLength(2);
    expect(toasts()).toEqual([]);
  });
});

describe('The words and what is sent', () => {
  const say = (key: string) => EN[key]!;
  const fact = (part: Partial<MemoryClaim>) => host.add({ content: 'x', ...part }) as MemoryClaim;

  it('reads a scope, a day and a file', () => {
    expect(['global', 'project:demo-app', 'channel:$&', 'person:p-1', 'team', 'project:', ''].map(scope => scopeWord(scope, say)))
      .toEqual(['Everywhere', 'Project demo-app', 'Channel $&', 'Person p-1', 'team', 'project:', '']);
    expect(dayWord('2026-12-01T09:30:00.123456789Z', new Date(2026, 5, 1))).toBe('Dec 1');
    expect(dayWord('2024-02-29T12:00:00.000000000Z', new Date(2026, 5, 1))).toBe('Feb 29, 2024');
    expect([dayWord('soon'), dayWord(undefined), dayField('soon')]).toEqual(['', '', '']);
    expect(['notes/release.md', './notes/release.md', '/data/bots/b1/memory/notes/release.md', 'notes/release.md:12', 'notes/release.md#days', 'src/notes/release.md'].map(path => fileOf(path, FILES)))
      .toEqual([...Array<string>(5).fill('notes/release.md'), null]);
  });

  it('takes as many characters as the Host counts', () => {
    const draft = (part: object) => ({ content: 'x', subject: 'x', kind: 'fact', scope: '', since: '', ...part });
    expect([{ content: '🚀'.repeat(8192) }, { subject: '🚀'.repeat(256) }, { scope: 'x'.repeat(256) }].map(part => draftProblem(draft(part), say))).toEqual([null, null, null]);
    expect([{ content: 'x'.repeat(8193) }, { subject: 'x'.repeat(257) }, { scope: 'x'.repeat(257) }].map(part => draftProblem(draft(part), say)?.field)).toEqual(['content', 'subject', 'scope']);
  });

  it('calls the bot’s own "global" what the page calls it, and takes the word back', () => {
    const everywhere = fact({ scope: 'global' }), project = fact({ scope: 'project:demo-app' });
    expect([draftOf(everywhere).scope, draftOf(project).scope]).toEqual(['', 'project:demo-app']);
    expect(['', ' Everywhere ', 'project:demo-app '].map(scope => saved({ ...draftOf(project), scope }, project, project).scope)).toEqual(['global', 'global', 'project:demo-app']);
  });

  it('sends two saves apart, even the same one', async () => {
    const same = { botId: 'b1', fact: { subject: 'x', scope: 'global', kind: 'fact', content: 'x' } };
    // What ran is remembered, so it doesn't get the words.
    expect(await Promise.all([runSaveFact({ ...same }), runSaveFact({ ...same })])).toEqual([undefined, undefined]);
    expect(host.sent('POST')).toHaveLength(2);
  });

  it('keeps the exact time of a day nobody touched', () => {
    const before = fact({ effective_at: '2026-12-01T09:30:00.123456789Z' });
    expect(saved(draftOf(before), before, before).effective_at).toBe('2026-12-01T09:30:00.123456789Z');
    expect(saved({ ...draftOf(before), since: '2026-12-03' }, before, before).effective_at).toBe(new Date(2026, 11, 3).toISOString());
    expect(saved({ ...draftOf(before), since: '' }, before, before)).not.toHaveProperty('effective_at');
  });

  it('finds what became of a fact, and what was before it', async () => {
    const { one, two, three } = chain();
    expect(await whereabouts('b1', three as MemoryClaim)).toEqual({ now: 'active' });
    expect(await whereabouts('b1', one as MemoryClaim)).toMatchObject({ now: 'replaced', by: { id: 'c3' } });
    expect(await earlierVersions('b1', three as MemoryClaim)).toMatchObject([{ id: two.id }, { id: one.id }]);
    // Those about the same thing are enough here; the last of these is on the third page of all.
    for (let n = 0, last = host.add({ content: 'v' }); n < 250; n += 1) last = host.add({ content: `v${n}`, supersedes_claim_id: last.id, effective_at: '2026-12-20T00:00:00.000000000Z' });
    asked = [];
    const old = host.add({ subject: 'Same', content: 'old', effective_at: '2026-01-01T00:00:00.000000000Z' });
    expect(await earlierVersions('b1', host.add({ subject: 'Same', content: 'new', supersedes_claim_id: old.id }) as MemoryClaim)).toMatchObject([{ id: old.id }]);
    expect(lists()).toHaveLength(1);
    expect(await earlierVersions('b1', host.add({ subject: 'Other', content: 'newer', supersedes_claim_id: old.id }) as MemoryClaim)).toMatchObject([{ id: old.id }]);
    expect(lists()).toHaveLength(5);
  });
});
