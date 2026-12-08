/**
 * M6: the Automations and Connectors detail pages (0.7.0 mockup) and the
 * Automations sidebar grouped by owner.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Session } from '@gian/shared';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { AutomationPage } from '../src/views/AutomationPage.js';
import { TimerView } from '../src/views/TimerView.js';
import { ConnectorTab } from '../src/components/shell/ConnectorsView.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { connectorCurl } from '../src/components/shell/ConnectorPage.js';
import { rememberConnectorToken, __resetConnectorTokensForTests } from '../src/bots/connector-tokens.js';
import { getSnapshot, resolveConfirm, __resetFeedback } from '../src/feedback.js';
import { mockFetch } from './setup.js';
import { createOperationHarness } from './operation-test-utils.js';
import { createFetchRouter, jsonResponse, makeRun, makeSchedule, scheduleListResponse } from './schedule-fixtures.js';

const BOT = {
  id: 'bot-1', name: 'gian-app lead', instructions: '', agentId: 'agent-codex', modelId: null, effort: null, createdAt: 1,
  sessionId: 'bot-chat', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null,
  deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
};
const botsResponse = () => jsonResponse({ bots: [BOT], agents: [{ id: 'agent-codex', name: 'Codex' }] });

describe('AutomationPage', () => {
  it('shows when, where, if busy, the prompt, recent runs and options; a run opens its turn', async () => {
    const schedule = makeSchedule({ control_session_id: 'bot-chat', name: 'Morning CI check', prompt: 'Check CI on main.' });
    mockFetch(createFetchRouter([
      { match: url => url === '/api/pa/bots', respond: botsResponse },
      { match: url => url.startsWith('/api/schedules/sch-1/runs'), respond: () => jsonResponse({ runs: [makeRun({ summary: 'Main green' })], next_cursor: null }) },
      { match: url => url.startsWith('/api/schedules/sch-1'), respond: () => jsonResponse(schedule) },
    ]).handler);
    const onOpenScheduledTurn = vi.fn();
    const onOpenConversation = vi.fn();
    render(
      <LocaleProvider locale="en">
        <AutomationPage scheduleId="sch-1" sessions={[]} onOpenScheduledTurn={onOpenScheduledTurn} onOpenConversation={onOpenConversation} />
      </LocaleProvider>,
      { wrapper: createOperationHarness().wrapper },
    );
    expect(await screen.findByRole('heading', { name: 'Morning CI check' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('automation-where')).toHaveTextContent('gian-app lead'));
    expect(screen.getByTestId('automation-where')).toHaveTextContent("Sends into the bot's own conversation. Runs on Claude.");
    expect(screen.getByTestId('automation-busy')).toHaveTextContent('If the bot is busy');
    expect(screen.getByTestId('automation-busy')).toHaveTextContent('Waits for the current turn');
    expect(screen.getByTestId('automation-prompt')).toHaveTextContent('Check CI on main.');
    expect(screen.getByTestId('automation-status')).toHaveTextContent('Active');
    const run = await screen.findByTestId('automation-run-run-1');
    expect(run).toHaveTextContent('Main green');
    fireEvent.click(within(run).getByTestId('schedule-run-open-run-1'));
    expect(onOpenScheduledTurn).toHaveBeenCalledWith('session-1', 'run-1');
    fireEvent.click(screen.getByTestId('schedule-open-chat'));
    expect(onOpenConversation).toHaveBeenCalledWith('bot-chat');
    // Run now / Pause / Edit at the top (in that order), Archive in the options.
    const actions = screen.getByTestId('automation-edit').parentElement!;
    expect([...actions.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Run now', 'Pause', 'Edit']);
    expect(within(screen.getByTestId('automation-options')).getByTestId('schedule-action-archive')).toBeInTheDocument();
    expect(screen.getAllByTestId('schedule-action-archive')).toHaveLength(1);
    expect(screen.getByTestId('automation-created')).toHaveTextContent('By gian-app lead on');
    // No "set by" line under the title (the mockup's header).
    expect(screen.getByTestId('automation-status').parentElement).not.toHaveTextContent('Set by');
    fireEvent.click(screen.getByTestId('automation-edit'));
    expect(screen.getByTestId('automation-editor')).toBeInTheDocument();
  });

  it('says a conversation automation runs beside a busy conversation', async () => {
    mockFetch(createFetchRouter([
      { match: url => url === '/api/pa/bots', respond: botsResponse },
      { match: url => url.startsWith('/api/schedules/sch-1/runs'), respond: () => jsonResponse({ runs: [], next_cursor: null }) },
      { match: url => url.startsWith('/api/schedules/sch-1'), respond: () => jsonResponse(makeSchedule()) },
    ]).handler);
    render(
      <LocaleProvider locale="en">
        <AutomationPage scheduleId="sch-1" sessions={[]} onOpenScheduledTurn={vi.fn()} onOpenConversation={vi.fn()} />
      </LocaleProvider>,
      { wrapper: createOperationHarness().wrapper },
    );
    expect(await screen.findByTestId('automation-busy')).toHaveTextContent('If the conversation is busy');
    expect(screen.getByTestId('automation-busy')).toHaveTextContent('Runs beside it');
    expect(screen.getByTestId('automation-where')).toHaveTextContent('Release watch');
    expect(screen.getByTestId('automation-runs')).toHaveTextContent('No runs yet.');
  });
});

describe('AutomationPage runs', () => {
  it('words the runs (Done, never a raw error key) and shows five until "All runs"', async () => {
    const runs = Array.from({ length: 7 }, (_, index) => makeRun({
      id: `run-${index}`,
      summary: `Run ${index}`,
      ...(index === 1 ? { status: 'failed', summary: null, error_code: 'SEND_FAILED', error_message: 'The Agent did not answer' } : {}),
    }));
    mockFetch(createFetchRouter([
      { match: url => url === '/api/pa/bots', respond: botsResponse },
      { match: url => url.startsWith('/api/schedules/sch-1/runs'), respond: () => jsonResponse({ runs, next_cursor: null }) },
      { match: url => url.startsWith('/api/schedules/sch-1'), respond: () => jsonResponse(makeSchedule({ trigger: { kind: 'cron', expression: '0 9 * * 1-5' } })) },
    ]).handler);
    render(
      <LocaleProvider locale="en">
        <AutomationPage scheduleId="sch-1" sessions={[]} onOpenScheduledTurn={vi.fn()} onOpenConversation={vi.fn()} />
      </LocaleProvider>,
      { wrapper: createOperationHarness().wrapper },
    );
    expect(await screen.findByTestId('automation-when')).toHaveTextContent('Weekdays at 09:00');
    const table = await screen.findByTestId('automation-runs');
    await waitFor(() => expect(table.querySelectorAll('.tr')).toHaveLength(5));
    expect(screen.getByTestId('automation-run-run-0')).toHaveTextContent('Done');
    expect(screen.getByTestId('automation-run-run-1')).toHaveTextContent('The Agent did not answer');
    expect(table).not.toHaveTextContent('schedule.runError');
    fireEvent.click(screen.getByTestId('automation-all-runs'));
    expect(table.querySelectorAll('.tr')).toHaveLength(7);
    expect(screen.queryByTestId('automation-all-runs')).toBeNull();
  });
});

describe('Automations sidebar grouped by owner', () => {
  it('lists each bot\'s automations under the bot, then the conversations\'', async () => {
    mockFetch(createFetchRouter([
      { match: url => url === '/api/pa/bots', respond: botsResponse },
      {
        match: url => url.startsWith('/api/schedules'),
        respond: () => scheduleListResponse([
          makeSchedule({ id: 'sch-bot', name: 'Morning CI check', control_session_id: 'bot-chat' }),
          makeSchedule({ id: 'sch-chat', name: 'Nightly soak report', control_session_id: 'chat-1', control_session_title: 'Relay soak test' }),
        ]),
      },
    ]).handler);
    render(
      <LocaleProvider locale="en">
        <TimerView layout="list" sessions={[{ id: 'chat-1', name: 'Relay soak test', executor: 'claude' } as Session]}
                   selectedScheduleId={null} onSelectSchedule={vi.fn()} onOpenScheduledTurn={vi.fn()}
                   onOpenConversation={vi.fn()} onCreateSchedule={vi.fn()} />
      </LocaleProvider>,
      { wrapper: createOperationHarness().wrapper },
    );
    const botGroup = await screen.findByTestId('timer-group-bot-bot-1');
    expect(botGroup).toHaveTextContent('gian-app lead');
    expect(within(botGroup).getByTestId('timer-row-sch-bot')).toBeInTheDocument();
    expect(screen.getByTestId('timer-group-conversations')).toHaveTextContent('Conversations');
    const chatGroup = screen.getByTestId('timer-group-chat-chat-1');
    expect(chatGroup).toHaveTextContent('Relay soak test');
    expect(within(chatGroup).getByTestId('timer-row-sch-chat')).toBeInTheDocument();
  });

  it('rows read "<schedule> · next <time>" with a quiet status dot; paused rows say Paused; actions are in the right-click menu', async () => {
    mockFetch(createFetchRouter([
      { match: url => url === '/api/pa/bots', respond: botsResponse },
      {
        match: url => url.startsWith('/api/schedules'),
        respond: () => scheduleListResponse([
          makeSchedule({ id: 'sch-bot', name: 'Morning CI check', control_session_id: 'bot-chat', trigger: { kind: 'cron', expression: '0 9 * * 1-5' } }),
          makeSchedule({ id: 'sch-off', name: 'Weekly memory review', control_session_id: 'bot-chat', status: 'paused', trigger: { kind: 'cron', expression: '0 20 * * 0' } }),
        ]),
      },
    ]).handler);
    render(
      <LocaleProvider locale="en">
        <ContextMenuProvider>
          <TimerView layout="list" sessions={[]} selectedScheduleId="sch-bot" onSelectSchedule={vi.fn()} onOpenScheduledTurn={vi.fn()}
                     onOpenConversation={vi.fn()} onCreateSchedule={vi.fn()} />
        </ContextMenuProvider>
      </LocaleProvider>,
      { wrapper: createOperationHarness().wrapper },
    );
    const group = await screen.findByTestId('timer-group-bot-bot-1');
    const row = within(group).getByTestId('timer-row-sch-bot');
    expect(row).toHaveClass('arow', 'on');
    expect(row.querySelector('.l2')).toHaveTextContent(/^Weekdays 09:00 · next /);
    expect(screen.getByTestId('timer-status-sch-bot')).toHaveClass('st', 'nolabel', 'done');
    expect(screen.getByTestId('timer-status-sch-bot')).toHaveAccessibleName('Active');
    const paused = screen.getByTestId('timer-row-sch-off');
    expect(paused).toHaveClass('paused');
    expect(paused.querySelector('.l2')).toHaveTextContent('Sundays 20:00 · Paused');
    // No hover buttons in the row; the right-click menu has them.
    expect(row.querySelectorAll('button')).toHaveLength(0);
    fireEvent.contextMenu(row);
    const labels = screen.getAllByRole('menuitem').map(item => item.textContent);
    expect(labels).toEqual(['Open', 'Run now', 'Pause', 'Archive']);
  });
});

describe('Connector page', () => {
  function route(calls: Array<{ url: string; method: string; body: unknown }>, bindings = [{ id: 'b-1', name: 'GitHub CI', wake: true }]) {
    mockFetch(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method !== 'GET') calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url === '/api/pa/bots') return botsResponse();
      if (url === '/api/pa/bots/bot-1') {
        return jsonResponse({ bot: BOT, workItems: [], workers: [], followups: [], asks: [], interactions: [], automations: [], history: [], events: [
          { id: 'ev-1', botId: 'bot-1', jobId: null, source: 'connector', kind: 'connector.check_suite', key: 'k', payload: { bindingId: 'b-1', name: 'GitHub CI', data: { pr: 231, conclusion: 'failure' } }, wake: true, state: 'delivered', error: null, createdAt: Date.parse('2026-12-05T14:01:00'), seenAt: Date.parse('2026-12-05T14:01:30'), delivery: 'seen' },
        ] });
      }
      if (url === '/api/pa/bots/bot-1/connectors' && method === 'GET') return jsonResponse({ available: true, bindings });
      if (url === '/api/pa/bots/bot-1/connectors' && method === 'POST') {
        const body = JSON.parse(String(init!.body)) as { name: string; wake: boolean };
        return jsonResponse({ binding: { id: 'b-2', name: body.name, wake: body.wake }, token: 'pa1_newtokenvalue000000000000000000000000000abcd' }, 201);
      }
      if (url.endsWith('/rotate')) return jsonResponse({ binding: bindings[0], token: 'pa1_replacement' });
      if (url.endsWith('/revoke')) return jsonResponse({ revoked: true });
      return jsonResponse({}, 404);
    });
  }

  function renderTab(connectorId: string, props: Partial<Parameters<typeof ConnectorTab>[0]> = {}) {
    render(<LocaleProvider locale="en"><ConnectorTab connectorId={connectorId} {...props} /></LocaleProvider>);
  }

  it('shows the endpoint, token, mode, the bot it reaches, recent events and a test command', async () => {
    __resetConnectorTokensForTests();
    route([]);
    const onOpenConversation = vi.fn();
    renderTab('bot-1:b-1', { onOpenConversation });
    expect(await screen.findByRole('heading', { name: 'GitHub CI' })).toBeInTheDocument();
    expect(screen.getByTestId('connector-endpoint')).toHaveTextContent(/\/integrations\/pa\/events$/);
    expect(screen.getByTestId('connector-token')).toHaveTextContent('pa1_');
    expect(screen.getByTestId('connector-copy-token')).toBeDisabled();
    expect(within(screen.getByTestId('connector-mode')).getByRole('button', { name: /Wake the bot/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('connector-mode-note')).toHaveTextContent('every event gives the bot a turn');
    const event = await screen.findByTestId('connector-event-ev-1');
    expect(event).toHaveTextContent('check_suite');
    expect(event).toHaveTextContent('pr: 231 · conclusion: failure');
    expect(event).toHaveTextContent('The bot got it at');
    fireEvent.click(screen.getByTestId('connector-open-bot'));
    expect(onOpenConversation).toHaveBeenCalledWith('bot-chat');
    expect(screen.getByTestId('connector-curl')).toHaveTextContent('$GIAN_CONNECTOR_TOKEN');
  });

  it('rotates the token: one Host operation preserves the binding and mode', async () => {
    __resetConnectorTokensForTests();
    __resetFeedback();
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    route(calls);
    const onOpenConnector = vi.fn();
    renderTab('bot-1:b-1', { onOpenConnector });
    fireEvent.click(await screen.findByTestId('connector-rotate'));
    await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
    resolveConfirm(getSnapshot().confirms[0]!.id, true);
    await waitFor(() => expect(onOpenConnector).toHaveBeenCalledWith('bot-1:b-1', 'GitHub CI'));
    expect(calls.map(call => `${call.method} ${call.url}`)).toEqual([
      'POST /api/pa/bots/bot-1/connectors/b-1/rotate',
    ]);
    expect(calls[0]!.body).toEqual({ wake: true });
  });

  it('shows a just-issued token once, and puts it in the test command', async () => {
    __resetConnectorTokensForTests();
    rememberConnectorToken('b-1', 'pa1_secretsecretsecretsecretsecretsecretsec1234');
    route([]);
    renderTab('bot-1:b-1');
    expect(await screen.findByTestId('connector-token-once')).toBeInTheDocument();
    expect(screen.getByTestId('connector-copy-token')).toBeEnabled();
    expect(screen.getByTestId('connector-token')).toHaveTextContent(/^pa1_secr.*1234$/);
    expect(connectorCurl('pa1_x')).toContain('Authorization: Bearer pa1_x');
  });

  it('revokes after a confirmation and closes the tab', async () => {
    __resetConnectorTokensForTests();
    __resetFeedback();
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    route(calls);
    const onClose = vi.fn();
    renderTab('bot-1:b-1', { onClose });
    fireEvent.click(await screen.findByTestId('connector-revoke'));
    await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
    resolveConfirm(getSnapshot().confirms[0]!.id, true);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.map(call => call.url)).toEqual(['/api/pa/bots/bot-1/connectors/b-1/revoke']);
  });

  it('issues a new connector from the bot\'s new-connector page', async () => {
    __resetConnectorTokensForTests();
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    route(calls, []);
    const onOpenConnector = vi.fn();
    renderTab('bot-1', { onOpenConnector });
    fireEvent.change(await screen.findByRole('textbox', { name: 'Connector name' }), { target: { value: 'Slack mentions' } });
    fireEvent.click(screen.getByRole('button', { name: /Record only/ }));
    fireEvent.click(screen.getByTestId('connector-issue'));
    await waitFor(() => expect(onOpenConnector).toHaveBeenCalledWith('bot-1:b-2', 'Slack mentions'));
    expect(calls[0]).toMatchObject({ url: '/api/pa/bots/bot-1/connectors', body: { name: 'Slack mentions', wake: false } });
  });
});
