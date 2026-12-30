/**
 * Where the answer to a message stands (v0.8.6), at the place that always
 * showed it: the chips and lines under the message and the line under the
 * composer. The Host's frames, lists and refusals are recorded from a real
 * one with a stand-in agent (fixtures/answer-requests.json, sample ids).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnswerRoom, answerRequestFrame, answerRequestsReconnected, noteReceiptRequests, parseAnswerRequest, resetAnswerRequestsForTests, useAnswers, type AnswerRequest,
} from '../src/conversations/answer-requests.js';
import { resetQuickRepliesForTests } from '../src/bots/quick-replies.js';
import { ConversationStore, type ConversationAdapter } from '../src/conversations/conversation-store.js';
import { ConversationView } from '../src/conversations/ConversationView.js';
import { deriveScopePendingStatus } from '../src/conversations/delivery-status.js';
import { LocalImExtrasContext, type LocalImExtras } from '../src/conversations/local-im-extras.js';
import { messageReceipts, phaseKey, scopeActivity, WAITS_AFTER_MS } from '../src/conversations/receipts-model.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { ConversationMessage } from '../src/conversations/shared-types.js';
import { LocaleProvider } from '../src/i18n/index.js';
import recorded from './fixtures/answer-requests.json' with { type: 'json' };
import { mockFetch } from './setup.js';

type Raw = Record<string, unknown>;
type Delivery = NonNullable<ConversationMessage['deliveries']>[number];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const [received, , running, posting, answered] = recorded.answered.frames as unknown as Raw[] as [Raw, Raw, Raw, Raw, Raw];
const [failedRow] = recorded.failedThenAnswered.requests as unknown as [Raw];
const frameOf = (name: 'answered' | 'firstReply' | 'failedThenAnswered' | 'pausedThenAnswered', state: string, epoch = 1) =>
  (recorded[name].frames as unknown as Raw[]).find(frame => frame.state === state && frame.epoch === epoch)!;
const firstReply = (recorded.firstReply.frames as unknown as Raw[]).find(frame => frame.ack_state === 'sent')!;
const row = (raw: Raw, more: Partial<AnswerRequest> = {}): AnswerRequest => { const { conversationId: _, ...one } = parseAnswerRequest(raw)!; return { ...one, ...more }; };
const message = (deliveries: Delivery[] = [{ botId: 'inbox', state: 'accepted' }], id = 'question') => ({ id, deliveries } as unknown as ConversationMessage);

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
beforeEach(() => { resetAnswerRequestsForTests(); resetQuickRepliesForTests(); });
afterEach(() => { clearScopeMemory(); vi.useRealTimers(); });

describe('what a row says at its message', () => {
  const at = (raw: Raw, more: Partial<AnswerRequest> = {}, deliveries?: Delivery[], now = Date.parse(String(raw.updated_at))) => {
    const { chips, lines } = messageReceipts(message(deliveries), new Map(), [row(raw, more)], now);
    return { chips: chips.map(chip => [chip.phase, chip.note].filter(Boolean).join(' ')), lines };
  };

  it('is one chip or one line, never two', () => {
    expect(at(received)).toEqual({ chips: ['picked_up'], lines: [] });
    expect(at(running)).toEqual({ chips: ['working'], lines: [] });
    expect(at(posting)).toEqual({ chips: ['working posting'], lines: [] });
    expect(at(answered)).toEqual({ chips: ['done'], lines: [] });
    const held = frameOf('pausedThenAnswered', 'held');
    expect(at(held, { reason: 'paused' })).toEqual({ chips: [], lines: [{ botId: 'inbox', state: 'paused' }] });
    expect(at(held, { reason: 'quota' })).toEqual({ chips: [], lines: [{ botId: 'inbox', state: 'quota' }] });
    expect(at({ ...held, state: 'cancelled' })).toEqual({ chips: [], lines: [{ botId: 'inbox', state: 'cancelled' }] });
    expect(at({ ...failedRow, state: 'expired' })).toEqual({ chips: [], lines: [{ botId: 'inbox', state: 'expired', request: { id: 'request-1', epoch: 1 } }] });
  });

  it('wins over what the delivery said last, and a reported phase says how the bot works', () => {
    // The answer is there, and the delivery of before is read a moment later.
    expect(at(answered, {}, [{ botId: 'inbox', state: 'working' }])).toEqual({ chips: ['done'], lines: [] });
    expect(at(frameOf('failedThenAnswered', 'running', 2), {}, [{ botId: 'inbox', state: 'failed', error: 'It stopped.' }])).toEqual({ chips: ['working'], lines: [] });
    const phases = new Map([[phaseKey('question', 'bot_inbox'), 'needs_you' as const]]);
    expect(messageReceipts(message([]), phases, [row(running)]).chips).toEqual([{ botId: 'bot_inbox', phase: 'needs_you' }]);
    expect(messageReceipts(message([]), phases, [row(answered)]).chips).toEqual([{ botId: 'bot_inbox', phase: 'done' }]);
  });

  it('names the reason in words, and offers Retry only where the Host does', () => {
    const words = recorded.failedThenAnswered.receipts[0]!.status_detail;
    // "failed" is no reason a person can read.
    expect(failedRow.error_summary).toBe('failed');
    expect(at(failedRow).lines).toEqual([{ botId: 'inbox', state: 'failed', request: { id: 'request-1', epoch: 1 } }]);
    expect(at(failedRow, {}, [{ botId: 'inbox', state: 'failed', error: words, dispatchId: 'im-receipt:bot_inbox' }]).lines)
      .toEqual([{ botId: 'inbox', state: 'failed', error: words, request: { id: 'request-1', epoch: 1 } }]);
    expect(at({ ...failedRow, retryable: false }).lines).toEqual([{ botId: 'inbox', state: 'failed' }]);
  });

  it('a first reply is not the answer', () => {
    expect(at(firstReply)).toEqual({ chips: ['working firstReply'], lines: [] });
    const now = Date.parse(String(firstReply.updated_at));
    expect(scopeActivity([message()], new Map(), new Map([['question', [row(firstReply)]]]), now)).toEqual({ working: ['inbox'], waiting: [], replied: ['inbox'] });
    // The answer is; then nothing is said of the first reply any more.
    const last = frameOf('firstReply', 'answered');
    expect(last.ack_state).toBe('sent');
    expect(at(last)).toEqual({ chips: ['done'], lines: [] });
    expect(scopeActivity([message()], new Map(), new Map([['question', [row(last)]]]), now)).toEqual({ working: [], waiting: [] });
    // One that failed after its first reply failed.
    expect(at({ ...failedRow, ack_state: 'sent' }).chips).toEqual(['failed']);
  });

  it('is of its own message only', () => {
    const rows = new Map([['one', [row(running)]], ['two', [row({ ...answered, id: 'request-2' })]]]);
    const both = [message(undefined, 'one'), message(undefined, 'two')];
    expect(scopeActivity(both, new Map(), rows).working).toEqual(['inbox']);
    expect(deriveScopePendingStatus(both, new Map(), new Map(), rows)).toMatchObject({ state: 'working', count: 1 });
  });

  it('a state of a later Host is none, and the message looks as before', () => {
    expect(parseAnswerRequest({ ...running, state: 'thinking_twice' })).toBeNull();
    expect(parseAnswerRequest({ ...running, epoch: '1' })).toBeNull();
    expect(parseAnswerRequest(null)).toBeNull();
    // The names of the Host's own store are the same states.
    expect(parseAnswerRequest({ ...running, state: 'main_running' })?.state).toBe('running');
  });
});

/** The Host of one conversation: what it lists, what it was asked, and how it answers a Retry. */
function host({ path = true, settings = recorded.settings.off as Raw, rows = [] as Raw[], retry = (() => json(recorded.failedThenAnswered.retry.go.body)) as (body: unknown) => Response | Promise<Response> } = {}) {
  const state = { rows, lists: 0, settingsRead: 0, retries: [] as unknown[], list: undefined as (() => Promise<Response>) | undefined };
  mockFetch(async (input, init) => {
    const url = String(input);
    if (url === '/api/pa/settings') { state.settingsRead += 1; return json({ ...settings, ...('requestPathEnabled' in settings && { requestPathEnabled: path }) }); }
    if (url === '/api/im/conversations/build/requests?limit=100') { state.lists += 1; return state.list ? state.list() : json({ requests: state.rows }); }
    if (url === '/api/im/requests/request-1/retry' && init?.method === 'POST') { const body: unknown = JSON.parse(String(init.body)); state.retries.push(body); return retry(body); }
    return json({ error: 'not found' }, 404);
  });
  return state;
}

const drawn: Record<string, number> = {};
function Shows({ id }: { id: string }) {
  const rows = useAnswers(id);
  drawn[id] = (drawn[id] ?? 0) + 1;
  return <p data-testid={id}>{rows.map(one => `${one.state} ${one.epoch}${one.firstReply ? ' first' : ''}${one.retryable ? ' retry' : ''}${one.reason && ` ${one.reason}`}`).join(' | ')}</p>;
}
const room = () => render(<AnswerRoom channelId="build"><Shows id="question" /><Shows id="other" /></AnswerRoom>);
const text = (id = 'question') => screen.getByTestId(id).textContent;
const frame = (raw: Raw, more: Raw = {}) => act(() => answerRequestFrame({ ...raw, ...more }));
/** Lets everything run that waits for an answer. */
const settle = () => act(async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); await new Promise(done => { setTimeout(done, 0); }); });

describe('the rows of a conversation', () => {
  it('come once with it, and go on with the frames', async () => {
    const at = host({ rows: [received] });
    room();
    await waitFor(() => expect(text()).toBe('received 1'));
    const states = recorded.firstReply.frames.map(raw => { frame(raw as unknown as Raw); return text(); });
    expect(states).toEqual(['received 1', 'queued 1', 'running 1', 'running 1 first', 'posting 1 first', 'answered 1 first']);
    expect(at).toMatchObject({ lists: 1, settingsRead: 1 });
  });

  it('a frame draws its own message alone', async () => {
    host({ rows: [received, { ...running, id: 'request-2', message_id: 'other' }] });
    room();
    await waitFor(() => expect(text('other')).toBe('running 1'));
    const before = { ...drawn };
    frame(running);
    expect(text()).toBe('running 1');
    expect(drawn.question).toBe(before.question! + 1);
    expect(drawn.other).toBe(before.other);
  });

  it('never go back: an older frame changes nothing', async () => {
    host({ rows: [failedRow] });
    room();
    await waitFor(() => expect(text()).toBe('failed 1 retry'));
    frame(frameOf('failedThenAnswered', 'running'));
    expect(text()).toBe('failed 1 retry');
    frame(frameOf('failedThenAnswered', 'running', 2));
    expect(text()).toBe('running 2');
    // The run before this one.
    frame(frameOf('failedThenAnswered', 'failed'));
    expect(text()).toBe('running 2');
  });

  it('a message answered together with another one has that one’s run: the list decides', async () => {
    const at = host({ rows: [{ ...frameOf('failedThenAnswered', 'running', 2) }] });
    room();
    await waitFor(() => expect(text()).toBe('running 2'));
    const together = { ...frameOf('failedThenAnswered', 'answered', 2), epoch: 1 };
    at.rows = [together];
    frame(together);
    await waitFor(() => expect(text()).toBe('answered 1'));
    expect(at.lists).toBe(2);
  });

  it('a list that was asked for before a frame does not undo it', async () => {
    const at = host();
    let give = (_: Response) => undefined as void;
    at.list = () => new Promise(done => { give = done; });
    room();
    await waitFor(() => expect(at.lists).toBe(1));
    frame(answered);
    expect(text()).toBe('answered 1');
    give(json({ requests: [running] }));
    await settle();
    expect(text()).toBe('answered 1');
    // Asked for later, it is the newer one, and a row that is gone from the whole list is gone.
    at.list = undefined;
    at.rows = [];
    act(() => answerRequestsReconnected());
    await waitFor(() => expect(text()).toBe(''));
  });

  it('are read again after a reconnect, with the setting', async () => {
    const at = host({ rows: [running] });
    room();
    await waitFor(() => expect(text()).toBe('running 1'));
    at.rows = [answered];
    act(() => answerRequestsReconnected());
    await waitFor(() => expect(text()).toBe('answered 1'));
    expect(at).toMatchObject({ lists: 2, settingsRead: 2 });
  });

  it('are not asked for on a Host without them', async () => {
    const off = host({ path: false, rows: [running] });
    const page = room();
    await waitFor(() => expect(off.settingsRead).toBe(1));
    await settle();
    expect(off.lists).toBe(0);
    expect(text()).toBe('');
    page.unmount();
    resetAnswerRequestsForTests();
    resetQuickRepliesForTests();
    const old = host({ settings: { workerStallMinutes: 15 }, rows: [running] });
    room();
    await waitFor(() => expect(old.settingsRead).toBe(1));
    await settle();
    expect(old.lists).toBe(0);
    expect(text()).toBe('');
  });

  it('know from the receipts why one waits, for that run and state alone', async () => {
    host({ rows: [frameOf('pausedThenAnswered', 'held')] });
    room();
    await waitFor(() => expect(text()).toBe('held 1'));
    act(() => noteReceiptRequests('build', recorded.pausedThenAnswered.receipts));
    expect(text()).toBe('held 1 paused');
    frame(frameOf('pausedThenAnswered', 'running'));
    expect(text()).toBe('running 1');
  });

  it('have the Retry of a message that is too old for the list', async () => {
    host();
    room();
    await settle();
    act(() => noteReceiptRequests('build', recorded.closedAtWork.receipts));
    expect(text()).toBe('failed 1 retry turn_failed');
    act(() => noteReceiptRequests('build', recorded.closedAtWork.receipts.map(one => ({ ...one, request: { ...one.request, retry: false } }))));
    expect(text()).toBe('');
  });
});

/** A channel with one message of the owner's and one bot that got it. */
function channelWith(deliveries: Delivery[]): ConversationAdapter {
  const channel = { channelId: 'build', epoch: 'epoch-1', revision: 1 }, owner = { id: 'owner', kind: 'owner', name: 'Owner' };
  const history = { ...channel, readThrough: 1, deliveredThrough: 1, visibleFence: 'issued', nextCursor: null, newerCursor: null, items: [
    { id: 'question', kind: 'post', seq: 1, createdAt: 1000, author: owner, text: 'Check the build', attachments: [], mentionedBotIds: [], summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false }, deliveries }] };
  const nothing = async () => { throw new Error('not here'); };
  return {
    directory: async () => ({ nextCursor: null, items: [{ ...channel, title: 'Build', kind: 'group', members: [owner, { id: 'inbox', kind: 'bot', name: 'Inbox' }], busy: false, unread: 0, needsYou: 0 }] }),
    history: async () => structuredClone(history), thread: nothing, tasks: async () => [], send: nothing, ack: async () => undefined, subscribe: () => () => undefined,
  };
}

async function open(deliveries: Delivery[]) {
  const store = new ConversationStore(channelWith(deliveries));
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }]]);
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={{ supports: () => false } as unknown as LocalImExtras}>
        <ConversationView store={store} channelId="build" bots={bots} pane={null} onPane={() => undefined} onOpenWorker={() => undefined} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  return screen.findByTestId('conversation-build');
}
const under = () => screen.getByTestId('post-question');
const bar = () => screen.queryByTestId('timeline-live-status');
const retryButtons = () => within(under()).queryAllByRole('button', { name: /^Retry/ });

describe('at a message', () => {
  it('shows a normal answer as always, and one that waits only after a while', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.parse(String(received.updated_at)) });
    host({ rows: [received] });
    await open([{ botId: 'inbox', state: 'pending' }]);
    await waitFor(() => expect(screen.getByTestId('receipt-question-inbox')).toHaveAttribute('data-phase', 'picked_up'));
    expect(screen.queryByTestId('deliveries-question')).toBeNull();
    act(() => { vi.advanceTimersByTime(WAITS_AFTER_MS + 100); });
    expect(screen.getByTestId('deliveries-question')).toHaveTextContent('Inbox · Queued');
    expect(screen.queryByTestId('receipt-question-inbox')).toBeNull();
    expect(bar()).toHaveTextContent('Queued — waiting for Inbox…');
    frame(running, { updated_at: new Date().toISOString() });
    expect(screen.getByTestId('receipt-question-inbox')).toHaveAccessibleName('Inbox: Working');
    expect(bar()).toHaveTextContent('Inbox is working…');
    frame(answered, { updated_at: new Date().toISOString() });
    expect(screen.getByTestId('receipt-question-inbox')).toHaveAccessibleName('Inbox: Replied');
    expect(bar()).toBeNull();
  });

  it('says that only the first reply is out', async () => {
    host({ rows: [firstReply] });
    await open([{ botId: 'inbox', state: 'working' }]);
    await waitFor(() => expect(screen.getByTestId('receipt-question-inbox')).toHaveAccessibleName('Inbox: Working · First reply sent, the answer is still to come'));
    expect(bar()).toHaveTextContent('Inbox sent a first reply and is still working on the answer…');
    frame(frameOf('firstReply', 'posting'));
    expect(screen.getByTestId('receipt-question-inbox')).toHaveAccessibleName('Inbox: Posting the answer');
    frame(frameOf('firstReply', 'answered'));
    expect(screen.getByTestId('receipt-question-inbox')).toHaveAccessibleName('Inbox: Replied');
    expect(bar()).toBeNull();
  });

  it('says what it waits for, in one place', async () => {
    host({ rows: [frameOf('pausedThenAnswered', 'held')] });
    await open([{ botId: 'inbox', state: 'accepted' }]);
    act(() => noteReceiptRequests('build', recorded.pausedThenAnswered.receipts));
    await waitFor(() => expect(screen.getByTestId('deliveries-question')).toHaveTextContent('Inbox · Paused'));
    expect(screen.queryByTestId('receipts-question')).toBeNull();
    expect(bar()).toHaveTextContent('Inbox is paused — message queued');
    act(() => noteReceiptRequests('build', recorded.pausedThenAnswered.receipts.map(one => ({ ...one, request: { ...one.request, reason: 'quota' } }))));
    expect(screen.getByTestId('deliveries-question')).toHaveTextContent('Inbox · Out of quota');
    expect(bar()).toHaveTextContent('Out of quota — waiting for Inbox…');
    expect(retryButtons()).toHaveLength(0);
  });

  it('says of a message that nobody answered why, without reading it out as an alert', async () => {
    host({ rows: [{ ...failedRow, state: 'expired', request_state: 'expired' }] });
    await open([{ botId: 'inbox', state: 'failed', dispatchId: 'im-receipt:bot_inbox', error: 'Too old.' }]);
    await waitFor(() => expect(screen.getByTestId('deliveries-question')).toHaveTextContent('Inbox · Not answered'));
    expect(screen.getByTestId('delivery-error-question-inbox')).toHaveTextContent('Gian was closed before Inbox got this, and by now it is too old to be answered by itself.');
    expect(within(under()).queryByRole('alert')).toBeNull();
    expect(retryButtons()).toHaveLength(1);
  });
});

describe('Retry', () => {
  const words = recorded.failedThenAnswered.receipts[0]!.status_detail;
  const failed: Delivery[] = [{ botId: 'inbox', state: 'failed', dispatchId: 'im-receipt:bot_inbox', error: words }];
  const ready = () => waitFor(() => expect(within(under()).getByTestId('receipt-question-inbox')).toHaveAttribute('data-phase', 'failed'));

  it('sends the run that is on the screen, once for two presses', async () => {
    let answer = (_: Response) => undefined as void;
    const at = host({ rows: [failedRow], retry: () => new Promise(done => { answer = done; }) });
    await open(failed);
    await waitFor(() => expect(at.lists).toBe(1));
    await ready();
    expect(screen.getByTestId('delivery-error-question-inbox')).toHaveTextContent(words);
    expect(retryButtons()).toHaveLength(1);
    fireEvent.click(retryButtons()[0]!);
    fireEvent.click(retryButtons()[0]!);
    await waitFor(() => expect(at.retries).toEqual([{ epoch: 1 }]));
    at.rows = [frameOf('failedThenAnswered', 'queued', 2)];
    answer(json(recorded.failedThenAnswered.retry.go.body));
    await waitFor(() => expect(retryButtons()).toHaveLength(0));
    expect(at.retries).toHaveLength(1);
    expect(screen.queryByTestId('delivery-error-question-inbox')).toBeNull();
    for (const state of ['running', 'posting', 'answered']) frame(frameOf('failedThenAnswered', state, 2));
    expect(screen.getByTestId('receipt-question-inbox')).toHaveAccessibleName('Inbox: Replied');
  });

  it('of a run that is over starts nothing and shows how it stands, without words of an error', async () => {
    const { old, unknown } = recorded.failedThenAnswered.retry;
    const at = host({ rows: [failedRow], retry: () => json(old.body, old.status) });
    await open(failed);
    await waitFor(() => expect(at.lists).toBe(1));
    await ready();
    // Another window tried again, and that run failed too.
    at.rows = [{ ...failedRow, epoch: 2, updated_at: '2026-12-29T13:55:00.000000000Z' }];
    fireEvent.click(retryButtons()[0]!);
    await waitFor(() => expect(at.lists).toBe(2));
    await waitFor(() => expect(retryButtons()[0]).toBeEnabled());
    expect(under()).not.toHaveTextContent('Retry failed');
    fireEvent.click(retryButtons()[0]!);
    await waitFor(() => expect(at.retries).toEqual([{ epoch: 1 }, { epoch: 2 }]));
    expect(under()).not.toHaveTextContent('cannot be retried');
    expect(unknown.status).toBe(404);
  });

  it('gives way to an answer that comes meanwhile', async () => {
    const at = host({ rows: [failedRow], retry: () => { act(() => answerRequestFrame(frameOf('failedThenAnswered', 'answered', 2))); return json(recorded.failedThenAnswered.retry.go.body); } });
    await open(failed);
    await waitFor(() => expect(at.lists).toBe(1));
    await ready();
    // The list that a Retry asks for is not there yet: the frame alone has to hold.
    at.list = () => new Promise(() => undefined);
    fireEvent.click(retryButtons()[0]!);
    await waitFor(() => expect(at.lists).toBe(2));
    await settle();
    expect(screen.getByTestId('receipt-question-inbox')).toHaveAccessibleName('Inbox: Replied');
    expect(retryButtons()).toHaveLength(0);
  });

  it('says so when the Host could not do it, and can be pressed again', async () => {
    const at = host({ rows: [failedRow], retry: () => json({ error: 'request unavailable' }, 500) });
    await open(failed);
    await waitFor(() => expect(at.lists).toBe(1));
    await ready();
    fireEvent.click(retryButtons()[0]!);
    await waitFor(() => expect(screen.getByTestId('delivery-retry-error-question-inbox')).toHaveTextContent('Retry failed'));
    expect(retryButtons()[0]).toBeEnabled();
  });

  it('is the one of before on a Host without the rows', async () => {
    const at = host({ path: false });
    await open(failed);
    await ready();
    const sent = vi.mocked(globalThis.fetch);
    fireEvent.click(retryButtons()[0]!);
    await waitFor(() => expect(sent.mock.calls.some(([url, init]) => String(url) === '/api/im/conversations/build/messages/question/receipts/bot_inbox/retry' && init?.body === '{}')).toBe(true));
    expect(at.retries).toEqual([]);
  });
});
