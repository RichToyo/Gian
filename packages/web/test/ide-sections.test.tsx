/**
 * Sidebar views of the IDE shell (0.7.0 Track A, M3): Automations and
 * Connectors list their items in the sidebar; each item opens a tab.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { TimerView } from '../src/views/TimerView.js';
import { ConnectorsView, ConnectorTab, connectorTabId } from '../src/components/shell/ConnectorsView.js';
import { mockFetch } from './setup.js';
import { createOperationHarness } from './operation-test-utils.js';
import { createFetchRouter, jsonResponse, makeSchedule, scheduleListResponse } from './schedule-fixtures.js';

function timer(layout: 'list' | 'detail', props: Partial<Parameters<typeof TimerView>[0]> = {}) {
  return render(
    <LocaleProvider locale="en">
      <TimerView
        layout={layout}
        sessions={[]}
        selectedScheduleId={null}
        onSelectSchedule={() => undefined}
        onOpenScheduledTurn={() => undefined}
        onOpenConversation={() => undefined}
        onCreateSchedule={() => undefined}
        {...props}
      />
    </LocaleProvider>,
    { wrapper: createOperationHarness().wrapper },
  );
}

describe('Automations sidebar view', () => {
  it('lists the automations under a compact header and reports them', async () => {
    const router = createFetchRouter([{
      match: url => url.startsWith('/api/schedules'),
      respond: () => scheduleListResponse([makeSchedule()]),
    }]);
    mockFetch(router.handler);
    const onSelect = vi.fn();
    const onSchedules = vi.fn();
    timer('list', { onSelectSchedule: onSelect, onSchedules });
    const row = await screen.findByTestId('timer-row-sch-1');
    expect(screen.getByRole('heading', { name: 'Automations' })).toHaveClass('side-head-title');
    // No detail beside the list: the automation opens as a tab.
    expect(screen.queryByTestId('schedule-detail-empty')).toBeNull();
    fireEvent.click(row.querySelector('.timer-row-main') ?? row);
    expect(onSelect).toHaveBeenCalledWith('sch-1');
    await waitFor(() => expect(onSchedules).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'sch-1', name: 'Nightly digest' })]));
  });

  it('shows only the selected automation in its tab', () => {
    mockFetch(createFetchRouter([]).handler);
    timer('detail');
    expect(screen.getByTestId('schedule-detail-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('timer-view')).toBeNull();
  });
});

describe('Connectors sidebar view', () => {
  function routeBots() {
    mockFetch(createFetchRouter([
      { match: url => url === '/api/pa/bots', respond: () => jsonResponse({ bots: [
        { id: 'bot-1', name: 'gian-app lead', agentId: 'a', sessionId: 's-1', activity: 'idle' },
        { id: 'bot-2', name: 'Inbox', agentId: 'a', sessionId: 's-2', activity: 'idle' },
      ], agents: [] }) },
      { match: url => url === '/api/pa/bots/bot-1/connectors', respond: () => jsonResponse({ available: true, bindings: [
        { id: 'b-1', name: 'GitHub CI', wake: true },
      ] }) },
      { match: url => url === '/api/pa/bots/bot-2/connectors', respond: () => jsonResponse({ available: true, bindings: [] }) },
    ]).handler);
  }

  it('lists only bot connectors, grouped by bot (MCP servers are in Settings); a click previews, a double-click keeps', async () => {
    routeBots();
    const onOpenConnector = vi.fn();
    render(<LocaleProvider locale="en"><ConnectorsView selected={null} onOpenConnector={onOpenConnector} /></LocaleProvider>);
    const row = await screen.findByTestId('connector-row-b-1');
    expect(screen.getByTestId('connectors-bot-bot-1')).toHaveTextContent('gian-app lead');
    expect(row).toHaveTextContent('GitHub CI');
    fireEvent.click(row);
    expect(onOpenConnector).toHaveBeenLastCalledWith(connectorTabId('bot-1', 'b-1'), 'GitHub CI', false);
    fireEvent.doubleClick(row);
    expect(onOpenConnector).toHaveBeenLastCalledWith('bot-1:b-1', 'GitHub CI', true);
    // A bot without connectors still has a row, to add one.
    fireEvent.click(screen.getByTestId('connectors-none-bot-2'));
    expect(onOpenConnector).toHaveBeenLastCalledWith('bot-2', 'Inbox', false);
    expect(screen.queryByTestId('connectors-mcp')).toBeNull();
    expect(screen.getByTestId('connectors-view')).not.toHaveTextContent('MCP');
  });

  it('shows a connector\'s page in its tab', async () => {
    routeBots();
    render(<LocaleProvider locale="en"><ConnectorTab connectorId="bot-1:b-1" /></LocaleProvider>);
    expect(await screen.findByRole('heading', { name: 'GitHub CI' })).toBeInTheDocument();
    expect(screen.getByTestId('connector-endpoint')).toHaveTextContent('/integrations/pa/events');
  });
});
