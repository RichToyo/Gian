// Owner answers to rich decision cards (SPEC "Owner answers and navigation for
// rich decision cards"; OWNERSHIP "Occurrence-addressed answers", Client UI):
// the card answers by occurrence through the owner operation with the
// rendered option ID and typed inputs, one key per answer reused on retry,
// then opens the channel, root and entry the receipt names. Tasks and Needs
// you open the same card. Against the fixture until Core mounts the route.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApprovalDecision } from '@gian/shared';
import { conversationLocalMethods } from '@gian/shared';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { DecisionAnswers } from '../src/conversations/decision-answers.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { httpConversations } from '../src/conversations/conversations-http.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { DecisionAnswerEnvelope, DecisionAnswerReceipt, TaskProjection } from '../src/conversations/shared-types.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { mockFetch } from './setup.js';
import { choose } from './select.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

const target = { kind: 'channel_entry', channelId: 'build', epoch: 'epoch-1', rootId: 'question', entryId: 'private-thread' } as const;
type Response = NonNullable<TaskProjection['ownerDecision']>['response'];
type Choice = Response['choices'][number];
const native: Choice = { kind: 'native', optionId: 'once', label: 'Allow once', decision: 'allow_once' };
const allow: Choice = { kind: 'decision', decision: 'allow_session' as ApprovalDecision, label: 'Allow for this chat' };
const deny: Choice = { kind: 'decision', decision: 'decline' as ApprovalDecision, label: 'Decline' };
const ask: Choice = { kind: 'ask', optionId: 'ask-7/1', label: 'Ship it' };

/** The scene's card (thread reply and task) asks `response`. */
function withCard(adapter: FixtureConversations, response: Response) {
  const scene = adapter.scenes[0]! as unknown as {
    thread: { items: Array<{ decision?: { response: Response } }> };
    task: { decision: { response: Response }; ownerDecision: { response: Response } };
  };
  scene.thread.items[0]!.decision!.response = response;
  scene.task.decision.response = response;
  scene.task.ownerDecision.response = response;
}

async function mount(adapter: FixtureConversations, answer: (envelope: DecisionAnswerEnvelope) => Promise<DecisionAnswerReceipt> = envelope => adapter.answerDecision(envelope)) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); await store.loadTasks('build'); });
  const runtime = createRuntime(store, null, { answer });
  runtime.requestThread('build', 'question');
  const onResolve = vi.fn();
  const onOpenWorker = vi.fn();
  const onOpenChannel = vi.fn();
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null}
                           onOpenWorker={onOpenWorker} onResolve={onResolve} onOpenChannel={onOpenChannel} />
    </LocaleProvider>,
  );
  const pane = await screen.findByTestId('thread-pane');
  await within(pane).findByText('Build passed.');
  const card = within(pane).queryByTestId('decision-occurrence')!;
  return { runtime, store, pane, card, onResolve, onOpenWorker, onOpenChannel, user: userEvent.setup() };
}

const answers = (adapter: FixtureConversations) =>
  adapter.writes.filter(write => write.op === 'answer').map(write => write.input as DecisionAnswerEnvelope);

describe('the answer store', () => {
  const receipt: DecisionAnswerReceipt = { occurrenceId: 'occurrence', target, answered: true, revision: 4 };

  it('reuses the key on retry and for the same answer again; another answer gets a new key', async () => {
    const answer = vi.fn<(envelope: DecisionAnswerEnvelope) => Promise<DecisionAnswerReceipt>>()
      .mockRejectedValueOnce(new Error('Provider offline'))
      .mockRejectedValueOnce(new Error('Provider offline'))
      .mockRejectedValueOnce(new Error('Provider offline'))
      .mockResolvedValue(receipt);
    const store = new DecisionAnswers(answer);
    expect(await store.submit('occurrence', target, 'once', {})).toBeNull();
    expect(store.getSnapshot().get('occurrence')).toMatchObject({ status: 'failed', error: 'Provider offline', optionId: 'once', target });
    await store.retry('occurrence');
    await store.submit('occurrence', target, 'once', {});
    const [first, second, third] = answer.mock.calls.map(([envelope]) => envelope);
    expect(second!.idempotency_key).toBe(first!.idempotency_key);
    expect(third!.idempotency_key).toBe(first!.idempotency_key);
    expect(await store.submit('occurrence', target, 'decline', {})).toEqual(receipt);
    const fourth = answer.mock.calls[3]![0];
    expect(fourth.idempotency_key).not.toBe(first!.idempotency_key);
    expect(fourth.params).toEqual({ occurrenceId: 'occurrence', target, optionId: 'decline', inputs: {} });
    expect(store.getSnapshot().get('occurrence')).toMatchObject({ status: 'answered', optionId: 'decline', receipt });
    // Answered stays answered.
    await store.submit('occurrence', target, 'once', {});
    expect(answer).toHaveBeenCalledTimes(4);
  });

  it('changed inputs are a new answer; a second click while sending joins the first', async () => {
    let release = (_value: DecisionAnswerReceipt) => {};
    const answer = vi.fn<(envelope: DecisionAnswerEnvelope) => Promise<DecisionAnswerReceipt>>()
      .mockRejectedValueOnce(new Error('Missing reason'))
      .mockImplementationOnce(() => new Promise(done => { release = done; }));
    const store = new DecisionAnswers(answer);
    await store.submit('occurrence', target, 'once', { why: 'x' });
    const sending = store.submit('occurrence', target, 'once', { why: 'Because the build is green' });
    const joined = store.submit('occurrence', target, 'once', { why: 'Because the build is green' });
    expect(store.getSnapshot().get('occurrence')?.status).toBe('sending');
    release(receipt);
    expect(await sending).toEqual(receipt);
    expect(await joined).toEqual(receipt);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(answer.mock.calls[1]![0].idempotency_key).not.toBe(answer.mock.calls[0]![0].idempotency_key);
    expect(answer.mock.calls[1]![0].params.inputs).toEqual({ why: 'Because the build is green' });
  });
});

describe('a rich card in a mounted conversation', () => {
  it('answers a native choice by occurrence with its exact option, then opens the entry', async () => {
    const adapter = fixtureConversations();
    withCard(adapter, { inputs: [], choices: [native, deny] });
    const { card, pane, onResolve, user } = await mount(adapter);
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(within(card).getByTestId('decision-answered-occurrence')).toHaveTextContent('Answered: Allow once'));
    expect(answers(adapter)).toEqual([{ idempotency_key: expect.any(String), params: { occurrenceId: 'occurrence', target, optionId: 'once', inputs: {} } }]);
    expect(conversationLocalMethods.answerDecision.params.safeParse(answers(adapter)[0]).success).toBe(true);
    expect(onResolve).not.toHaveBeenCalled();
    // Answered (v0.8.5): one line says what was chosen, and nothing is left to press.
    expect(within(card).queryAllByRole('button')).toEqual([]);
    await waitFor(() => expect(pane.querySelector('[data-entry-id="private-thread"]')).toHaveAttribute('data-focused', 'true'));
  });

  it('the first way to say yes stands out, saying no never does, not even as the first', async () => {
    const adapter = fixtureConversations();
    withCard(adapter, { choices: [deny, native, allow], inputs: [] });
    const { card } = await mount(adapter);
    const look = within(card).getAllByRole('button').map(button => [button.textContent, button.classList.contains('ui-btn-primary')]);
    expect(look).toEqual([['Decline', false], ['Allow once', true], ['Allow for this chat', false]]);
  });

  it('sends typed inputs keyed by field ID, and asks for a required field first', async () => {
    const adapter = fixtureConversations();
    withCard(adapter, {
      choices: [allow, deny],
      inputs: [
        { id: 'why', label: 'Why?', type: 'text', required: true },
        { id: 'notes', label: 'Notes', type: 'multiline_text', required: false },
        { id: 'level', label: 'Level', type: 'single_select', required: false, choices: [{ value: 'low', displayName: 'Low' }, { value: 'high', displayName: 'High' }] },
        { id: 'tags', label: 'Tags', type: 'multi_select', required: false, choices: [{ value: 'a', displayName: 'Alpha' }, { value: 'b', displayName: 'Beta' }, { value: 'c', displayName: 'Gamma' }] },
        { id: 'confirm', label: 'I checked the diff', type: 'boolean', required: false },
        { id: 'token', label: 'Token', type: 'text', required: false, sensitive: true },
      ],
    });
    const { card, user } = await mount(adapter);
    await user.click(within(card).getByRole('button', { name: 'Allow for this chat' }));
    expect(within(card).getByRole('alert')).toHaveTextContent('Fill in “Why?” first.');
    expect(answers(adapter)).toHaveLength(0);

    await user.type(within(card).getByLabelText(/Why\?/), 'Build is green');
    choose(within(card).getByLabelText('Level'), 'high');
    await user.click(within(card).getByLabelText('Alpha'));
    await user.click(within(card).getByLabelText('Gamma'));
    await user.click(within(card).getByLabelText('I checked the diff'));
    const token = within(card).getByLabelText('Token');
    expect(token).toHaveAttribute('type', 'password');
    await user.type(token, 's3cret');
    await user.click(within(card).getByRole('button', { name: 'Allow for this chat' }));
    await waitFor(() => expect(answers(adapter)).toHaveLength(1));
    expect(answers(adapter)[0]!.params).toEqual({
      occurrenceId: 'occurrence', target, optionId: 'allow_session',
      inputs: { why: 'Build is green', level: 'high', tags: ['a', 'c'], confirm: true, token: 's3cret' },
    });
    await waitFor(() => expect(within(card).getByTestId('decision-answered-occurrence')).toBeInTheDocument());
    // Answered: the fields (sensitive one included) are gone.
    expect(within(card).queryByLabelText('Token')).toBeNull();
  });

  it('answers an ask with its exact option and no inputs', async () => {
    const adapter = fixtureConversations();
    withCard(adapter, { inputs: [], choices: [ask, { ...ask, optionId: 'ask-7/0', label: 'Hold' }] });
    const { card, user } = await mount(adapter);
    await user.click(within(card).getByRole('button', { name: 'Ship it' }));
    await waitFor(() => expect(answers(adapter)).toHaveLength(1));
    expect(answers(adapter)[0]!.params).toEqual({ occurrenceId: 'occurrence', target, optionId: 'ask-7/1', inputs: {} });
  });

  it('shows why an answer failed, re-reads the card’s room, and Retry reuses the key', async () => {
    const adapter = fixtureConversations();
    withCard(adapter, { inputs: [], choices: [native, deny] });
    const { card, user } = await mount(adapter);
    const tasks = vi.spyOn(adapter, 'tasks');
    adapter.failAnswers(1, 'The Worker is offline');
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('Your answer didn’t go through. The Worker is offline'));
    await waitFor(() => expect(tasks).toHaveBeenCalled());
    expect(within(card).getByRole('button', { name: 'Allow once' })).toBeEnabled();
    await user.click(within(card).getByTestId('decision-retry-occurrence'));
    await waitFor(() => expect(within(card).getByTestId('decision-answered-occurrence')).toBeInTheDocument());
    const [first, retry] = answers(adapter);
    expect(retry!.idempotency_key).toBe(first!.idempotency_key);
    expect(retry!.params).toEqual(first!.params);
  });

  it('opens the channel the receipt names when the card lives in another room', async () => {
    const adapter = fixtureConversations();
    withCard(adapter, { inputs: [], choices: [native] });
    const elsewhere = { ...target, channelId: 'inbox-dm', rootId: 'question', entryId: 'private-thread' };
    const { runtime, card, onOpenChannel, user } = await mount(adapter, async envelope =>
      ({ occurrenceId: envelope.params.occurrenceId, target: elsewhere, answered: true, revision: 9 }));
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(onOpenChannel).toHaveBeenCalledWith('inbox-dm'));
    expect(runtime.takePane('inbox-dm')).toEqual({ kind: 'thread', rootId: 'question', focusEntryId: 'private-thread' });
  });

  it('opens the card from Tasks at its entry', async () => {
    const adapter = fixtureConversations();
    const { runtime, pane, user } = await mount(adapter);
    act(() => runtime.requestPane('build', { kind: 'tasks' }));
    await user.click(await screen.findByTestId('task-go-card-task'));
    await waitFor(() => expect(pane.isConnected ? pane : screen.getByTestId('thread-pane')).toBeInTheDocument());
    const thread = screen.getByTestId('thread-pane');
    await waitFor(() => expect(thread.querySelector('[data-entry-id="private-thread"]')).toHaveAttribute('data-focused', 'true'));
  });

  it('a card nobody can place (no target, no task) answers nothing', async () => {
    const adapter = fixtureConversations();
    const scene = adapter.scenes[0]! as unknown as { thread: { items: Array<{ decision?: { target?: unknown; occurrenceId: string } }> }; task: Record<string, unknown> };
    scene.thread.items[0]!.decision = { ...scene.thread.items[0]!.decision!, occurrenceId: 'orphan', target: undefined };
    const { pane, onResolve, onOpenWorker, user } = await mount(adapter);
    const card = within(pane).getByTestId('decision-orphan');
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    expect(answers(adapter)).toHaveLength(0);
    expect(onResolve).not.toHaveBeenCalled();
    expect(onOpenWorker).not.toHaveBeenCalled();
  });
});

describe('the Host route', () => {
  it('posts the envelope to the occurrence’s answer route and surfaces the Host’s reason', async () => {
    const host = fixtureHost();
    mockFetch(host.fn);
    const adapter = httpConversations();
    const request = conversationScene().decisionAnswer as DecisionAnswerEnvelope;
    const receipt = await adapter.answerDecision(request);
    expect(receipt).toEqual({ occurrenceId: 'occurrence', target, answered: true, revision: expect.any(Number) });
    const call = host.calls.find(item => item.url.includes('/decisions/'))!;
    expect(call).toMatchObject({ method: 'POST', url: '/api/pa/decisions/occurrence/answer', body: request });
    // The same key with other data is refused by the Host, and the reason comes back.
    await expect(adapter.answerDecision({ ...request, params: { ...request.params, optionId: 'allow_session' } })).rejects.toThrow('idempotency key reused');
    // A malformed answer never leaves the client.
    const before = host.calls.length;
    await expect(adapter.answerDecision({ ...request, params: { ...request.params, inputs: { x: 3 } } } as never)).rejects.toThrow();
    expect(host.calls).toHaveLength(before);
  });
});
