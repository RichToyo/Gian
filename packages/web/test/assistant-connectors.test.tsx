// Connectors page, bot part: issue access for a local integration (the
// token is shown once) and revoke it, per bot, on the bots API.
import { describe, expect, it, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LocaleProvider } from '../src/i18n/index.js';
import type { BotConnector } from '../src/bots/bots-client.js';
import { AssistantConnectors } from '../src/assistants/AssistantConnectors.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import { mockFetch } from './setup.js';

type Call = { url: string; method: string; body: unknown };

const BOT = {
  id: 'bot-1', name: 'Release bot', instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1,
  sessionId: 's', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null,
  deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
};

function install(calls: Call[], bindings: BotConnector[] = [], off = false) {
  mockFetch(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === '/api/pa/bots') {
      return new Response(JSON.stringify(off ? { bots: [], agents: [], enabled: false } : { bots: [BOT], agents: [] }));
    }
    if (url === '/api/pa/bots/bot-1/connectors' && method === 'GET') {
      return new Response(JSON.stringify({ available: true, bindings }));
    }
    if (url === '/api/pa/bots/bot-1/connectors' && method === 'POST') {
      return new Response(JSON.stringify({ binding: { id: 'bind-9', name: 'GitHub CI', wake: true }, token: 'pa1_secret' }), { status: 201 });
    }
    if (url === '/api/pa/bots/bot-1/connectors/bind-1/revoke') return new Response(JSON.stringify({ revoked: true }));
    return new Response('{}', { status: 404 });
  });
}

describe('AssistantConnectors', () => {
  beforeEach(() => __resetFeedback());

  it('lists each bot with its connectors', async () => {
    install([], [{ id: 'bind-1', name: 'Nightly script', wake: false, creatorBotId: BOT.id,
      createdAt: 100, lastEventAt: 101, description: 'Nightly CI' }]);
    render(<LocaleProvider locale="en"><AssistantConnectors /></LocaleProvider>);
    const bot = await screen.findByTestId('pa-connectors-bot-1');
    expect(bot).toHaveTextContent('Release bot');
    expect(await within(bot).findByTestId('pa-binding-bind-1')).toHaveTextContent('Nightly script');
    const row = within(bot).getByTestId('pa-binding-bind-1');
    for (const text of ['Records only', 'Added by Release bot', 'Nightly CI', 'Created', 'Last event', 'events received'])
      expect(row).toHaveTextContent(text);
  });

  it('issues access and offers the token once', async () => {
    const calls: Call[] = [];
    install(calls);
    const user = userEvent.setup();
    render(<LocaleProvider locale="en"><AssistantConnectors /></LocaleProvider>);
    const bot = await screen.findByTestId('pa-connectors-bot-1');
    const name = await within(bot).findByRole('textbox', { name: 'Connector name' });
    await user.type(name, 'GitHub CI');
    await user.click(within(bot).getByRole('checkbox'));
    await user.click(within(bot).getByRole('button', { name: 'Issue access' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ url: '/api/pa/bots/bot-1/connectors', method: 'POST', body: { name: 'GitHub CI', wake: true } });
    const issued = await screen.findByTestId('pa-connector-token');
    expect(issued).toHaveTextContent('shown only once');
    expect(issued).not.toHaveTextContent('pa1_secret');
    expect(within(bot).getByTestId('pa-binding-bind-9')).toHaveTextContent('Wakes the bot');
  });

  it('revokes after a confirmation', async () => {
    const calls: Call[] = [];
    install(calls, [{ id: 'bind-1', name: 'Nightly script', wake: false }]);
    const user = userEvent.setup();
    render(<LocaleProvider locale="en"><AssistantConnectors /></LocaleProvider>);
    const binding = await screen.findByTestId('pa-binding-bind-1');
    await user.click(within(binding).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
    resolveConfirm(getSnapshot().confirms[0]!.id, true);
    await waitFor(() => expect(screen.queryByTestId('pa-binding-bind-1')).toBeNull());
    expect(calls.map(call => call.url)).toEqual(['/api/pa/bots/bot-1/connectors/bind-1/revoke']);
  });

  it('says so when bots are turned off', async () => {
    install([], [], true);
    render(<LocaleProvider locale="en"><AssistantConnectors /></LocaleProvider>);
    expect(await screen.findByTestId('assistant-connectors-off')).toHaveTextContent('turned off');
  });
});
