// A bot's conversation in the ordinary chat view (0.7 bots): the owner's
// message goes to the bot's queue, never through the plain session send;
// deliveries read as the owner's words and one-line events; its questions
// are answered from Needs you cards.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { mockFetch } from './setup.js';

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
        return new Response(JSON.stringify({ event: event({ key: body.key, payload: { text: body.text } }) }), { status: 202 });
      }
      return new Response(JSON.stringify({ ask: { id: 'ask-1', status: 'answered' } }));
    }
    const bot = { ...BOT, activity: fixture.activity ?? 'idle' };
    if (url === '/api/pa/bots') return new Response(JSON.stringify({ bots: [bot], agents: [] }));
    if (url === '/api/pa/bots/bot-1') {
      return new Response(JSON.stringify({
        bot, workItems: [], workers: [], followups: [], interactions: [], automations: [], history: [],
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
    localStorage.clear();
    clearComposerCapabilityCaches();
  });

  it("sends the owner's message to the bot's queue, never as a plain session message", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    installBot(sent);
    const user = userEvent.setup();
    const { onSend } = renderChat(sessionContractFixture({ id: 'bot-chat', status: 'done' }));
    // The status pill appears once the bot is known.
    await screen.findByTestId('chat-status');

    typeInlineComposer(screen.getByRole('textbox'), 'Ship it today');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.url).toBe('/api/pa/bots/bot-1/messages');
    expect(sent[0]!.body).toMatchObject({ text: 'Ship it today', key: expect.any(String) });
    expect(onSend).not.toHaveBeenCalled();
    // The message shows at once, as sent, until the bot receives it.
    expect(await screen.findByText('Ship it today')).toBeInTheDocument();
    expect(await screen.findByTestId('bot-message-sent')).toHaveTextContent('Sent');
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
