/** The Connectors page on a Host in memory (fixtures/connectors-host.ts). */
import { useState, type ReactNode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect } from 'vitest';
import type { Session } from '@gian/shared';
import { notifyConnectorsChanged } from '../src/bots/connectors-changed.js';
import type { BotView } from '../src/bots/bots-client.js';
import { MenuProvider } from '../src/ui/index.js';
import { ConnectorsPage } from '../src/connectors8/ConnectorsPage.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConnectorsHost, connectorsFetch, type HostServer } from './fixtures/connectors-host.js';
import { createOperationHarness } from './operation-test-utils.js';
import { mockFetch } from './setup.js';

export const bot = (id: string, name: string, more: object = {}): BotView => ({
  id, name, instructions: '', agentId: 'cc', modelId: null, effort: null, createdAt: 1, sessionId: `s-${id}`, workspaceId: null, taskId: null,
  conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0,
  activeWorkers: 0, openAsks: 0, openWorkItems: 0, color: 'green', icon: null, ...more,
}) as unknown as BotView;
export const ADA = bot('ada', 'Ada');
export const BEN = bot('ben', 'Ben');
export const CODING = {
  id: 's-code', name: 'Refactor the store', executor: 'codex', proxy_plugin_id: null, status: 'idle', unread: 0, archived: 0, type: 'chat', workspace_id: 'w1',
  updated_at: '2026-12-12T10:00:00Z', created_at: '2026-12-12T09:00:00Z',
} as unknown as Session;

export const server = (id: string, name: string, more: Partial<HostServer> = {}): HostServer => ({
  id, name, description: '', icon: '', transport: 'streamable-http', url: `https://${id}.example.test/mcp`, args: [], env_keys: [], enabled: true, ...more,
});
export const command = (id: string, name: string, line: string, more: Partial<HostServer> = {}): HostServer => {
  const [program, ...args] = line.split(' ');
  return server(id, name, { transport: 'stdio', url: '', command: program, args, ...more });
};

/** A Host that tells the page what changed, as its socket does. */
export function connectorsHost(): ConnectorsHost {
  const host = new ConnectorsHost();
  host.onChanged = botId => act(() => notifyConnectorsChanged(botId));
  mockFetch(connectorsFetch(host, url => (url === '/api/pa/bots' ? new Response(JSON.stringify({ bots: [], agents: [] })) : null)));
  return host;
}

export function inApp(node: ReactNode) {
  const operations = createOperationHarness();
  const Operations = operations.wrapper;
  return { operations, node: <Operations><LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider></Operations> };
}

/** The page as the rail has it: what is picked is its place. */
function Placed(props: Omit<Parameters<typeof ConnectorsPage>[0], 'place'> & { at?: string | null }) {
  const [id, show] = useState<string | null>(props.at ?? null);
  const [binding, bind] = useState(props.binding ?? null);
  return <ConnectorsPage {...props} binding={binding} place={{ id, show: next => { bind(null); show(next); } }} />;
}

export async function openPage(host: ConnectorsHost, props: Partial<Parameters<typeof Placed>[0]> = {}) {
  const user = userEvent.setup();
  const { operations, node } = inApp(<Placed bots={[ADA, BEN]} sessions={[CODING]} {...props} />);
  const view = render(node);
  await waitFor(() => expect(host.requests.length).toBeGreaterThan(0));
  await waitFor(() => expect(within(screen.getByTestId('conn8-group-builtin')).getAllByRole('img', { name: 'Healthy' })).not.toHaveLength(0));
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  const detail = () => screen.getByTestId('conn8-detail');
  return {
    user, operations, view, detail,
    row: (id: string) => screen.findByTestId(`conn8-row-${id}`),
    pick: async (id: string) => { await user.click(await screen.findByTestId(`conn8-row-${id}`)); await waitFor(() => expect(detail()).toHaveAttribute('data-entry', id)); },
    /** The menu of the connector, or of one of its bots. */
    menu: async (item: string | RegExp, of = 'conn8-title-menu') => {
      await user.click(screen.getByTestId(of));
      await user.click(await screen.findByRole('menuitem', { name: item }));
    },
    /** One of its parts, in the row under its name. */
    part: (key: string) => user.click(screen.getByTestId(`conn8-tab-${key}`)),
    in: (testId: string) => within(screen.getByTestId(testId)),
  };
}

/** What was asked of the Host with these methods, as "METHOD path". */
export const asked = (host: ConnectorsHost, ...methods: string[]): string[] => host.requests
  .filter(request => methods.includes(request.method)).map(request => `${request.method} ${request.path}`);
