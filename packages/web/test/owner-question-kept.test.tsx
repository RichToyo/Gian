// v0.8.5, #181: a bot's question in its message can be answered in words, and
// stays there with the answer once it has one. A question of a bot without a
// job counts as seen like any other. A Host that drops the message with the
// answer leads nobody to where it was.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetFeedback } from '../src/feedback.js';
import { answeredHere } from '../src/conversations/answered-text.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { answerWords } from '../src/conversations/ConversationMessages.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { fixtureConversations } from '../harness/fixtures/fixture-conversations.js';
import { clearScopeMemory, writePane } from '../src/conversations/scope-memory.js';
import type { ConversationDecision, ConversationHistory, ConversationMessage, ConversationThread, DecisionAnswerEnvelope } from '../src/conversations/shared-types.js';
import { fakeEyes } from './eyes.js';

const eyes = fakeEyes();
beforeEach(() => { eyes.install(); __resetFeedback(); localStorage.clear(); writePane('build', null); });
afterEach(() => { clearScopeMemory(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const target = { kind: 'channel_entry', channelId: 'build', epoch: 'epoch-1', rootId: 'ask_1', entryId: 'ask_1' } as const;
/** As `loadDecisions` sends a question without choices (internal/pa/owner_decisions.go). */
const words = {
  choices: [{ kind: 'native', optionId: 'ask_1/answer', decision: 'allow_once', label: 'Answer' }],
  inputs: [{ id: 'answer', label: 'Answer', type: 'multiline_text', required: true }],
} as const;
const choices = { choices: [{ kind: 'ask', optionId: 'ask_1/0', label: 'Ship now' }, { kind: 'ask', optionId: 'ask_1/1', label: 'Wait' }], inputs: [] } as const;

/** A bot that asked something without a job: a message of its own, and no task has it. `keeps`: the message stays once it is answered. */
async function mount({ keeps = true, response = words as typeof words | typeof choices } = {}) {
  const adapter = fixtureConversations();
  const scene = adapter.scenes[0]! as unknown as { history: ConversationHistory; thread: ConversationThread; task: unknown; directory: { items: Array<{ needsYou: number }> } };
  scene.task = null;
  const reply = scene.thread.items.find(item => item.decision)!;
  delete (reply as { decision?: unknown }).decision;
  scene.directory.items[0]!.needsYou = 1;
  const post = { ...structuredClone(scene.history.items[0]!), kind: 'post', id: 'ask_1', seq: 90, author: reply.author, text: 'Which dock?', summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
    decision: { occurrenceId: 'ask_1', target, response } } as unknown as ConversationMessage;
  (scene.history.items as ConversationMessage[]).push(post as never);
  const sent: DecisionAnswerEnvelope[] = [];
  const answer = async (envelope: DecisionAnswerEnvelope) => {
    sent.push(envelope);
    const said = envelope.params.inputs.answer ?? 'Ship now';
    scene.directory.items[0]!.needsYou = 0;
    scene.history.revision += 1;
    const at = scene.history.items.findIndex(item => item.id === 'ask_1');
    const { decision: _decision, ...rest } = scene.history.items[at]!;
    (scene.history.items as unknown[]).splice(at, 1, ...(keeps ? [{ ...rest, text: `Which dock?\n\nAnswered at 2026-12-26 09:00:00: ${String(said)}` }] : []));
    return { occurrenceId: 'ask_1', target, answered: true as const, revision: scene.history.revision };
  };
  const thread = adapter.thread.bind(adapter);
  adapter.thread = async (channelId, rootId, query, signal) => {
    if (rootId !== 'ask_1') return thread(channelId, rootId, query, signal);
    const root = scene.history.items.find(item => item.id === 'ask_1');
    if (!root) throw new Error('/api/pa/channels/build/threads/ask_1 failed (404)');
    return structuredClone({ ...scene.thread, root, items: [], nextCursor: null }) as ConversationThread;
  };
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null, { answer });
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={vi.fn()} onOpenInBot={vi.fn()} />
      <Toaster />
    </LocaleProvider>,
  );
  return { sent, runtime, card: await screen.findByTestId('decision-ask_1'), user: userEvent.setup() };
}

describe('a question without choices', () => {
  it('is answered in words where it stands, and only with some', async () => {
    const { card, user, sent } = await mount();
    const button = within(card).getByRole('button', { name: 'Answer' });
    await user.click(button);
    expect(within(card).getByRole('alert')).toHaveTextContent('Fill in “Answer” first.');
    expect(sent).toEqual([]);
    await user.type(within(card).getByRole('textbox', { name: /Answer/ }), 'North dock{Enter}Gate 2');
    await user.click(button);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.params).toEqual({ occurrenceId: 'ask_1', target, optionId: 'ask_1/answer', inputs: { answer: 'North dock\nGate 2' } });
  });

  it('then stands there with the answer, and the page goes to it', async () => {
    const { card, user } = await mount();
    await user.type(within(card).getByRole('textbox', { name: /Answer/ }), 'North dock');
    await user.click(within(card).getByRole('button', { name: 'Answer' }));
    const pane = await screen.findByTestId('thread-pane');
    await waitFor(() => expect(within(pane).getByTestId('thread-root-ask_1')).toHaveTextContent(/Which dock\?.*Answered at .*: North dock/));
    expect(within(pane).queryByTestId('decision-ask_1')).toBeNull();
    expect(screen.queryByTestId('answered-toast')).toBeNull();
    expect(screen.queryByTestId('jump-toast')).toBeNull();
  });
});

describe('a question that belongs to no task', () => {
  it('has no pill while it is on the screen; out of it, the pill leads to it', async () => {
    const { card, user } = await mount();
    eyes.sees(card, true);
    await waitFor(() => expect(screen.queryByTestId('needs-pill')).toBeNull());
    // The head says all the time that something waits.
    expect(screen.getByTestId('needs-jump')).toBeInTheDocument();
    eyes.sees(card, false);
    eyes.scrolled.mockClear();
    await user.click(await screen.findByTestId('needs-pill'));
    await waitFor(() => expect(eyes.scrolled).toHaveBeenCalledWith('ask_1'));
    expect(screen.queryByTestId('thread-pane')).toBeNull();
  });
});

describe('a Host that drops the question with its answer', () => {
  it.each([['pressed', choices, 'Ship now'], ['typed', words, 'North dock']] as const)('stays where the page is and says what was answered: %s', async (_how, response, said) => {
    const { card, user, sent } = await mount({ keeps: false, response });
    if (response === words) await user.type(within(card).getByRole('textbox', { name: /Answer/ }), said);
    await user.click(within(card).getByRole('button', { name: response === words ? 'Answer' : said }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(await screen.findByTestId('answered-toast')).toHaveTextContent(`Answered: ${said}`);
    expect(screen.queryByTestId('thread-pane')).toBeNull();
    expect(screen.queryByTestId('jump-toast')).toBeNull();
  });
});

it('an answer in one line is its words, but never those of a secret field', () => {
  const said = (sensitive: boolean) => answerWords({ response: { ...words, inputs: [{ ...words.inputs[0], sensitive }] } } as unknown as ConversationDecision,
    { optionId: 'ask_1/answer', inputs: { answer: 'North' } });
  expect([said(false), said(true)]).toEqual(['North', 'Answer']);
});

describe('the time of an answer', () => {
  // In the year of the answers, which they then leave out.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 28) }); });
  afterEach(() => { vi.useRealTimers(); });
  const page = (text: string, kind = 'bot') => answeredHere({ items: [{ text, author: { kind } }], root: { text, author: { kind } } });
  const at = new Date(Date.UTC(2026, 11, 26, 9)), pad = (value: number) => String(value).padStart(2, '0');
  const local = `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  it('is the reader’s own, not the one of the database', () => {
    expect(page('Which dock?\n\nAnswered at 2026-12-26 09:00:00: North').items[0]!.text).toBe(`Which dock?\n\nAnswered at ${local}: North`);
    expect(page('Allow?\n\nResolved at 2026-12-26T09:00:00Z').root!.text).toBe(`Allow?\n\nResolved at ${local}`);
  });
  it('leaves other words alone', () => {
    for (const text of ['Answered at 2026-12-26 09:00:00: North', 'It was\n\nAnswered at noon', 'x\n\nAnswered at 2026-12-26 09:00:00 by Ada']) expect(page(text).items[0]!.text).toBe(text);
    expect(page('x\n\nAnswered at 2026-12-26 09:00:00: y', 'owner').items[0]!.text).toContain('09:00:00');
  });
});
