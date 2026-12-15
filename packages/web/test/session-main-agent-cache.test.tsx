import { act, render, screen, waitFor } from '@testing-library/react';
import type { Session, UserAgentStatus, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAgent,
  deleteAgent,
  invalidateAgentCache,
  loadAgents,
  peekAgents,
  uninstallIntegration,
} from '../src/api.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionMain } from '../src/views/SessionMain.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';

const workspace: Workspace = {
  id: 'workspace-e2e05-cache',
  name: 'E2E05 cache workspace',
  path: '/tmp/e2e05-cache-workspace',
  sort_order: 0,
  hidden: 0,
  pinned: 0,
  created_at: '2026-12-15T00:00:00.000Z',
  updated_at: '2026-12-15T00:00:00.000Z',
};

function makeAgent(id: string, name: string): UserAgentStatus {
  return {
    id,
    name,
    pluginId: 'kimi',
    proxy: 'kimi',
    home: { kind: 'custom', path: `/tmp/${id}` },
    cliPath: null,
    defaults: { model: '', thinking: '', mode: '' },
    proxyName: 'kimi',
    ready: true,
    enabled: true,
    cli: { state: 'ready', path: '/runtime/kimi', version: '1.0.0', source: 'managed' },
    plugin: {
      state: 'ready',
      path: '/runtime/kimi-proxy',
      version: '1.0.0',
      source: 'github-release',
      defaults: { model: '', thinking: '', mode: '' },
    },
    runtimeProfile: null,
    officialInstallUrl: '',
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeCallbacks() {
  return {
    onSend: vi.fn(),
    onSendSkill: vi.fn(),
    onStop: vi.fn(),
    onApprove: vi.fn(),
    onQueueAdd: vi.fn(),
    onQueueRemove: vi.fn(),
    onQueueUpdate: vi.fn(),
    onQueueClear: vi.fn(),
    onQueueSendNow: vi.fn(),
    onSteer: vi.fn(),
    onSetMode: vi.fn(),
    onSetModel: vi.fn(),
    onSetEffort: vi.fn(),
    onSetServiceTier: vi.fn(),
    onSetNativeConfig: vi.fn(),
    onReopen: vi.fn(),
    onShowChanges: vi.fn(),
    onShowLastTurnChanges: vi.fn(),
  };
}

function renderSessionMain(session: Session, callbacks = makeCallbacks()) {
  return (
    <LocaleProvider locale="en">
      <SessionMain
        session={session}
        workspace={workspace}
        items={[]}
        hydrated
        pending={false}
        queue={[]}
        workingTreeId={null}
        branch={null}
        {...callbacks}
      />
    </LocaleProvider>
  );
}

function createFetchStub(getAgents: () => UserAgentStatus[]) {
  const agentUrls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

    if (url === '/api/agents' || url === '/api/agents?refresh=1') {
      agentUrls.push(url);
      return jsonResponse({ agents: getAgents() });
    }
    if (url.includes('/capabilities')) {
      return jsonResponse({ capabilities: { 'turn.steer': 1 } });
    }
    if (url.includes('/models')) {
      return jsonResponse({ models: [] });
    }
    if (url.includes('/slash')) {
      return jsonResponse({ commands: [] });
    }
    if (url.includes('/changed')) {
      return jsonResponse({ files: [] });
    }
    if (url.includes('/native-config')) {
      return jsonResponse({ options: [] });
    }
    return jsonResponse({});
  });

  return { fetchMock, agentUrls };
}

describe('HOST-E2E-05 integration: SessionMain with real api.ts 30s agentCache', () => {
  beforeEach(() => {
    localStorage.clear();
    clearComposerCapabilityCaches();
    invalidateAgentCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    invalidateAgentCache();
  });

  it('bypasses stale empty 30s agentCache when opening a newly created agent session', async () => {
    let serverAgents: UserAgentStatus[] = [];
    const { fetchMock, agentUrls } = createFetchStub(() => serverAgents);
    vi.stubGlobal('fetch', fetchMock);

    // Fresh boot primes the 30s module-level agentCache with [].
    expect(await loadAgents()).toEqual([]);
    expect(peekAgents()).toEqual([]);
    expect(agentUrls).toEqual(['/api/agents']);

    // Within the 30s TTL, a new agent is created out-of-band (e.g. API/MCP/another window).
    const newlyCreated = makeAgent('agent-fresh-within-ttl', 'Fresh Kimi Worker');
    serverAgents = [newlyCreated];

    // Confirm a plain cached loadAgents() still returns stale [].
    expect(await loadAgents()).toEqual([]);
    expect(agentUrls).toEqual(['/api/agents']);

    // Render SessionMain for the newly created agent's session.
    const session = sessionContractFixture({
      id: 'sess-fresh-agent',
      agent_id: newlyCreated.id,
      status: 'done',
    });
    render(renderSessionMain(session));

    await waitFor(() => expect(agentUrls).toEqual(['/api/agents', '/api/agents?refresh=1']));
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();
    expect(peekAgents()).toEqual([newlyCreated]);
  });

  it('still opens DeletedAgentDialog when agent is absent even after refresh=1', async () => {
    const existing = makeAgent('agent-still-here', 'Existing Agent');
    const { fetchMock, agentUrls } = createFetchStub(() => [existing]);
    vi.stubGlobal('fetch', fetchMock);

    // Prime cache with existing agent.
    expect(await loadAgents()).toEqual([existing]);

    const orphanedSession = sessionContractFixture({
      id: 'sess-deleted-agent',
      agent_id: 'agent-truly-deleted',
      status: 'done',
    });
    render(renderSessionMain(orphanedSession));

    await waitFor(() => expect(agentUrls).toEqual(['/api/agents', '/api/agents?refresh=1']));
    expect(await screen.findByTestId('deleted-agent-overlay')).toBeInTheDocument();
  });

  it('makes zero extra /api/agents requests when switching to an agent already in knownAgents', async () => {
    const first = makeAgent('agent-alpha', 'Alpha');
    const second = makeAgent('agent-beta', 'Beta');
    const { fetchMock, agentUrls } = createFetchStub(() => [first, second]);
    vi.stubGlobal('fetch', fetchMock);

    const callbacks = makeCallbacks();
    const view = render(renderSessionMain(
      sessionContractFixture({ id: 'sess-alpha', agent_id: first.id, status: 'idle' }),
      callbacks,
    ));

    await waitFor(() => expect(agentUrls).toEqual(['/api/agents?refresh=1']));
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();

    view.rerender(renderSessionMain(
      sessionContractFixture({ id: 'sess-beta', agent_id: second.id, status: 'idle' }),
      callbacks,
    ));
    await act(async () => {
      await Promise.resolve();
    });

    expect(agentUrls).toEqual(['/api/agents?refresh=1']);
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();
  });

  it('keeps agentCache consistent across mutations and concurrent refresh requests', async () => {
    const created = makeAgent('agent-created', 'Created');
    let resolveInitialFetch!: (res: Response) => void;
    const urls: string[] = [];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      urls.push(`${init?.method ?? 'GET'} ${url}`);

      if (url === '/api/agents' && !init?.method) {
        return new Promise<Response>(resolve => { resolveInitialFetch = resolve; });
      }
      if (url === '/api/agents?refresh=1') {
        return Promise.resolve(jsonResponse({ agents: [created] }));
      }
      if (url === '/api/agents' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ agent: created }));
      }
      if (url === `/api/agents/${created.id}` && init?.method === 'DELETE') {
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (url === '/api/proxies/kimi/uninstall' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({
          receipt: { removedAgents: 1, removedRuntime: true, removedProxy: true },
        }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Start a non-refresh loadAgents() that stays in flight.
    const staleLoad = loadAgents();

    // A concurrent refresh=1 request must NOT coalesce onto the non-refresh request.
    const refreshed = await loadAgents({ refresh: true });
    expect(refreshed).toEqual([created]);
    expect(peekAgents()).toEqual([created]);

    // When the stale non-refresh request resolves later, it must NOT overwrite newer cache state.
    resolveInitialFetch(jsonResponse({ agents: [] }));
    await staleLoad;
    expect(peekAgents()).toEqual([created]);

    // deleteAgent removes the agent from warm cache.
    await deleteAgent(created.id);
    expect(peekAgents()).toEqual([]);

    // createAgent adds the agent to warm cache.
    await createAgent({ name: 'Created', pluginId: 'kimi' });
    expect(peekAgents()).toEqual([created]);

    // uninstallIntegration invalidates the cache so the next load fetches fresh state.
    await uninstallIntegration('kimi');
    expect(peekAgents()).toBeNull();
  });
});
