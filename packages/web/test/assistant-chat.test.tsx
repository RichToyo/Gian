// A bot's conversation in the ordinary chat view (0.7 bots): the owner's
// message goes to the bot's queue, never through the plain session send;
// deliveries read as the owner's words and one-line events; its questions
// are answered from Needs you cards.
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { answeredAsk } from './go-host.js';
import { mockFetch } from './setup.js';
import { refreshBot } from '../src/bots/bots-store.js';
import { clearSessionOutbox } from '../src/session-outbox.js';
import { browserLocks, writtenElsewhere } from './other-window.js';

vi.mock('../src/api.js', () => {
  const never = () => new Promise<never>(() => {});
  return {
    loadChanged: never,
    loadProxyModels: never,
    loadProxyCapabilities: async () => ({ capabilities: {} }),
    loadSlashCommands: never,
    loadSessionSlashCommands: never,
    loadNativeConfig: never,
    loadAgents: async () => [],
  };
});

const workspace: Workspace = {
  id: 'workspace-contract', name: 'Contract workspace', path: '/tmp/contract-workspace',
  sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-08-08T00:00:00.000Z', updated_at: '2026-08-08T00:00:00.000Z',
};

const BOT = {
  id: 'bot-1', name: 'Lead', instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1,
  sessionId: 'bot-chat', workspaceId: 'workspace-contract', taskId: 'bot-task', conversationError: null,
  homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0,
  openAsks: 0, openWorkItems: 0,
};

interface BotFixture {
  events?: unknown[];
  asks?: unknown[];
  activity?: string;
  workers?: unknown[];
  /** So many of the owner's messages don't reach the Host. */
  lost?: number;
}

function event(overrides: Record<string, unknown>) {
  return {
    id: 'ev-1', botId: 'bot-1', jobId: null, source: 'user', kind: 'message', key: 'k-1', payload: { text: 'hi' },
    wake: true, state: 'pending', error: null, createdAt: Date.parse('2026-12-04T14:02:00'), seenAt: null, delivery: 'sent',
    ...overrides,
  };
}

function installBot(sent: Array<{ url: string; body: unknown }>, fixture: BotFixture = {}) {
  mockFetch(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      sent.push({ url, body });
      if (url.endsWith('/messages')) {
        if (sent.length <= (fixture.lost ?? 0)) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ event: event({ key: body.key, payload: { text: body.text } }) }), { status: 202 });
      }
      return Response.json(answeredAsk({ id: 'ask-1', botId: 'bot-1', question: 'Reply to Mara now?', options: ['Yes', 'Later'] }, String(body.answer)));
    }
    const bot = { ...BOT, activity: fixture.activity ?? 'idle' };
    if (url === '/api/pa/bots') return new Response(JSON.stringify({ bots: [bot], agents: [] }));
    if (url === '/api/pa/bots/bot-1') {
      return new Response(JSON.stringify({
        bot, workItems: [], workers: fixture.workers ?? [], followups: [], interactions: [], automations: [], history: [],
        events: fixture.events ?? [], asks: fixture.asks ?? [],
      }));
    }
    if (url === '/api/pa/jobs') return new Response(JSON.stringify({ jobs: [] }));
    return new Response('{}', { status: 404 });
  });
}

function renderChat(session: Session, items: TranscriptItem[] = []) {
  const onSend = vi.fn();
  render(
    <LocaleProvider locale="en">
      <SessionMain
        session={session}
        workspace={workspace}
        items={items}
        hydrated
        pending={false}
        queue={[]}
        workingTreeId={null}
        branch={null}
        onSend={onSend}
        onSendSkill={vi.fn()}
        onStop={vi.fn()}
        onApprove={vi.fn()}
        onQueueAdd={vi.fn()}
        onQueueRemove={vi.fn()}
        onQueueUpdate={vi.fn()}
        onQueueClear={vi.fn()}
        onQueueSendNow={vi.fn()}
        onSteer={vi.fn()}
        onSetMode={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetServiceTier={vi.fn()}
        onSetNativeConfig={vi.fn()}
        onReopen={vi.fn()}
        onShowChanges={vi.fn()}
        onShowLastTurnChanges={vi.fn()}
      />
    </LocaleProvider>,
  );
  return { onSend };
}

describe('a bot conversation', () => {
  beforeEach(() => {
    __resetFeedback();
    clearSessionOutbox();
    localStorage.clear();
    clearComposerCapabilityCaches();
  });

  it("sends the owner's message to the bot's queue, never as a plain session message", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    installBot(sent);
    const user = userEvent.setup();
    const { onSend } = renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }));
    // Once the bot is known, the box is for it.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toContain('/api/pa/bots/bot-1'));

    await user.type(screen.getByRole('textbox'), 'Ship it today');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.url).toBe('/api/pa/bots/bot-1/messages');
    expect(sent[0]!.body).toMatchObject({ text: 'Ship it today', key: expect.any(String) });
    expect(onSend).not.toHaveBeenCalled();
    // The message shows at once, as sent, until the bot receives it.
    expect(await screen.findByText('Ship it today')).toBeInTheDocument();
    expect(await screen.findByTestId('bot-message-sent')).toHaveTextContent('Sent');
  });

  it('one that got lost on the way says so and goes out again under its own key: the Host takes it once', async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    installBot(sent, { lost: 1 });
    const user = userEvent.setup();
    renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toContain('/api/pa/bots/bot-1'));
    await user.type(screen.getByRole('textbox'), 'Ship it today');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const failed = await screen.findByTestId('bot-message-failed');
    await user.click(within(failed).getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(await screen.findByTestId('bot-message-sent')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-message-failed')).toBeNull();
    expect(screen.getAllByText('Ship it today')).toHaveLength(1);
  });

  it('one that got lost is still there after the conversation was left, and once Gian has it, it is not', async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    const events: unknown[] = [];
    installBot(sent, { lost: 1, events });
    const user = userEvent.setup();
    const chat = () => renderChat(sessionContractFixture({ id: 'bot-chat', status: 'running' }));
    chat();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toContain('/api/pa/bots/bot-1'));
    typeInlineComposer(screen.getByRole('textbox'), 'Ship it today');
    // Into the running answer.
    await user.keyboard('{Control>}{Enter}{/Control}');
    await screen.findByTestId('bot-message-failed');
    cleanup();
    chat();
    expect(await screen.findByTestId('bot-message-failed')).toHaveTextContent('Not delivered');
    expect(screen.getByText('Ship it today')).toBeInTheDocument();
    // It had arrived, only the answer to it got lost.
    events.push(event({ key: `owner:${(sent[0]!.body as { key: string }).key}`, payload: { text: 'Ship it today' } }));
    await act(() => refreshBot('bot-1'));
    await waitFor(() => expect(screen.queryByTestId('bot-message-failed')).toBeNull());
    expect(screen.getAllByText('Ship it today')).toHaveLength(1);
    expect(Object.keys(localStorage).filter(key => key.startsWith('gian.session.outbox'))).toEqual([]);
  });

  it('one whose window was closed has failed, and one on its way in another window is that one\'s', async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    installBot(sent);
    const locks = browserLocks();
    try {
      void navigator.locks.request('gian.page:other', () => new Promise(() => {}));
      renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }));
      writtenElsewhere('gian.session.outbox.v1.web-1', { id: 'web-1', session: 'bot-chat', text: 'From the other window', at: 5, by: 'other', state: 'sending' });
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toContain('/api/pa/bots/bot-1'));
      expect(screen.queryByText('From the other window')).toBeNull();
      act(() => locks.close('other'));
      const failed = await screen.findByTestId('bot-message-failed');
      expect(failed).toHaveTextContent('Not delivered · Gian was closed before it was sent.');
      await userEvent.setup().click(within(failed).getByRole('button', { name: 'Send again' }));
      await waitFor(() => expect(sent.map(one => (one.body as { key: string }).key)).toEqual(['web-1']));
    } finally { locks.remove(); }
  });

  it('one the Host could not hand over says why and goes out again as a new one; a cancelled one only says so', async () => {
    const sent: Array<{ url: string; body: { key?: string; text?: string } }> = [];
    installBot(sent, { events: [
      event({ key: 'k-1', payload: { text: 'First' }, state: 'failed', delivery: 'failed', error: 'The agent is gone.' }),
      event({ id: 'ev-2', key: 'k-2', payload: { text: 'Second' }, state: 'cancelled', delivery: 'cancelled' }),
    ] });
    const user = userEvent.setup();
    renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }));
    const failed = await screen.findByTestId('bot-message-failed');
    expect(failed).toHaveTextContent('The agent is gone.');
    const cancelled = screen.getByTestId('bot-message-cancelled');
    expect(within(cancelled).queryByRole('button')).toBeNull();
    await user.click(within(failed).getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.text).toBe('First');
    expect(sent[0]!.body.key).not.toBe('k-1');
  });

  it('shows messages Gian holds for the bot as sent until they are delivered', async () => {
    installBot([], { events: [event({ payload: { text: 'Check #231 too' } })] });
    renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }));
    expect(await screen.findByText('Check #231 too')).toBeInTheDocument();
    expect(screen.getByTestId('bot-message-sent')).toHaveTextContent('Sent');
  });

  it('reads a delivered batch as the owner\'s words and one tagged line per event', async () => {
    installBot([]);
    renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }), [{
      kind: 'user', id: 'u1', exec: 'codex', ts: 1_000, turn: 1,
      text: '[Gian: 2 items arrived]\n\nOwner: Ship it today\n\n[Gian event / worker / worker.completed / ev-9]\n{"sessionId":"w-1","title":"Fix relay","report":"All green","awaitingReply":true}',
    }]);
    expect(await screen.findByText('Ship it today')).toBeInTheDocument();
    expect(screen.queryByText(/items arrived/)).toBeNull();
    expect(screen.getByText(/finished and waits for a reply/)).toBeInTheDocument();
  });

  it('shows a single delivered owner message as typed', async () => {
    installBot([]);
    renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }), [{
      kind: 'user', id: 'u1', exec: 'codex', ts: 1_000, turn: 1, text: 'Ship it today',
    }]);
    expect(await screen.findByText('Ship it today')).toBeInTheDocument();
  });

  it('shows an urgent Worker note steered into a running turn as a Worker line', async () => {
    installBot([]);
    renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }), [{
      kind: 'user', id: 'u1', exec: 'codex', ts: 1_000, turn: 1,
      text: '[Gian, while you work] Worker "Fix relay" (session w-1) has shown no output for 12 minutes.',
    }]);
    const line = await screen.findByText('Worker "Fix relay" has shown no output for 12 minutes.');
    expect(line.closest('[data-target-session]')).toHaveAttribute('data-target-session', 'w-1');
  });

  it("answers the bot's question from its Needs you card", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    installBot(sent, {
      activity: 'needs_you',
      asks: [{ id: 'ask-1', botId: 'bot-1', jobId: null, question: 'Reply to Mara now?', options: ['Yes', 'Later'],
        sessionId: null, interactionId: null, status: 'open', answer: null, createdAt: 1, answeredAt: null }],
    });
    const user = userEvent.setup();
    renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }));
    const card = await screen.findByTestId('bot-ask-ask-1');
    expect(card).toHaveTextContent('Reply to Mara now?');
    await user.click(screen.getByTestId('bot-ask-option-Later'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ url: '/api/pa/bots/bot-1/asks/ask-1/answer', body: { answer: 'Later' } });
    expect(await screen.findByText('You answered: Later')).toBeInTheDocument();
    expect(getSnapshot().toasts).toEqual([]);
  });

  it('leaves an ordinary chat on the plain session send', async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    installBot(sent);
    const user = userEvent.setup();
    const { onSend } = renderChat(sessionContractFixture({ id: 'plain', status: 'done' }));
    typeInlineComposer(screen.getByRole('textbox'), 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend.mock.calls[0]?.[0]).toBe('hello');
    expect(sent).toHaveLength(0);
  });
});
