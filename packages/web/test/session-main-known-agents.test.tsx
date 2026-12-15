import { act, render, screen, waitFor } from '@testing-library/react';
import type { Session, UserAgentStatus, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionMain } from '../src/views/SessionMain.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { clearComposerCapabilityCaches, fetchSteerCached } from '../src/components/composer/capabilities.js';

const loadAgentsMock = vi.fn<(options?: { refresh?: boolean }) => Promise<UserAgentStatus[]>>();

vi.mock('../src/api.js', () => {
  const never = () => new Promise<never>(() => {});
  return {
    loadChanged: never,
    loadProxyModels: never,
    loadProxyCapabilities: async () => ({ capabilities: { 'turn.steer': 1 } }),
    loadSlashCommands: never,
    loadSessionSlashCommands: never,
    loadNativeConfig: never,
    loadAgents: (options?: { refresh?: boolean }) => loadAgentsMock(options),
  };
});

const workspace: Workspace = {
  id: 'workspace-e2e05',
  name: 'E2E05 workspace',
  path: '/tmp/e2e05-workspace',
  sort_order: 0,
  hidden: 0,
  pinned: 0,
  created_at: '2026-12-14T00:00:00.000Z',
  updated_at: '2026-12-14T00:00:00.000Z',
};

function makeAgent(id: string, name: string): UserAgentStatus {
  return {
    id,
    name,
    plugin_id: 'kimi',
    executor: 'kimi',
    enabled: true,
    ready: true,
    status: 'ready',
    issues: [],
    created_at: '2026-12-14T00:00:00.000Z',
    updated_at: '2026-12-14T00:00:00.000Z',
  } as unknown as UserAgentStatus;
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

describe('HOST-E2E-05: SessionMain knownAgents refresh before DeletedAgentDialog', () => {
  beforeEach(async () => {
    localStorage.clear();
    loadAgentsMock.mockReset();
    clearComposerCapabilityCaches();
    await fetchSteerCached('codex');
  });

  it('refreshes knownAgents when opening a newly created agent/worker session after mount and does NOT show DeletedAgentDialog', async () => {
    // Initial mount sees an empty agent list (fresh data dir).
    loadAgentsMock.mockResolvedValueOnce([]);

    const callbacks = makeCallbacks();
    const initialSession = sessionContractFixture({
      id: 'sess-initial',
      agent_id: null,
      status: 'idle',
    });

    const view = render(renderSessionMain(initialSession, callbacks));
    await waitFor(() => expect(loadAgentsMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();

    // Now a new agent + delegated Worker session is created after mount.
    // Use a deferred promise to confirm there is ZERO premature modal flash while re-validating.
    let resolveRefresh!: (agents: UserAgentStatus[]) => void;
    loadAgentsMock.mockImplementationOnce(
      () => new Promise<UserAgentStatus[]>(resolve => { resolveRefresh = resolve; }),
    );

    const workerSession = sessionContractFixture({
      id: 'sess-worker-new',
      agent_id: 'agent-created-after-mount',
      status: 'done',
    });

    view.rerender(renderSessionMain(workerSession, callbacks));

    // Must not flash DeletedAgentDialog while refresh is in flight.
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();
    await waitFor(() => expect(loadAgentsMock).toHaveBeenCalledTimes(2));
    expect(loadAgentsMock).toHaveBeenNthCalledWith(2, { refresh: true });
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();

    // Server confirms the newly created agent exists.
    await act(async () => {
      resolveRefresh([makeAgent('agent-created-after-mount', 'Kimi Worker')]);
    });

    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();
  });

  it('does not issue extra loadAgents calls when switching to an agent already in knownAgents', async () => {
    const first = makeAgent('agent-one', 'Agent One');
    const second = makeAgent('agent-two', 'Agent Two');
    loadAgentsMock.mockResolvedValueOnce([first, second]);

    const callbacks = makeCallbacks();
    const firstSession = sessionContractFixture({
      id: 'sess-one',
      agent_id: first.id,
      status: 'idle',
    });

    const view = render(renderSessionMain(firstSession, callbacks));
    await waitFor(() => expect(loadAgentsMock).toHaveBeenCalledTimes(1));
    expect(loadAgentsMock).toHaveBeenNthCalledWith(1, { refresh: true });
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();

    const secondSession = sessionContractFixture({
      id: 'sess-two',
      agent_id: second.id,
      status: 'idle',
    });

    view.rerender(renderSessionMain(secondSession, callbacks));
    await act(async () => {
      await Promise.resolve();
    });

    expect(loadAgentsMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();
  });

  it('still renders DeletedAgentDialog once fresh loadAgents confirms the agent was genuinely deleted', async () => {
    const existing = makeAgent('agent-existing', 'Existing Agent');
    loadAgentsMock.mockResolvedValueOnce([existing]);

    const callbacks = makeCallbacks();
    const liveSession = sessionContractFixture({
      id: 'sess-live',
      agent_id: existing.id,
      status: 'idle',
    });

    const view = render(renderSessionMain(liveSession, callbacks));
    await waitFor(() => expect(loadAgentsMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('deleted-agent-overlay')).not.toBeInTheDocument();

    // Switch to a session referencing a genuinely deleted agent.
    loadAgentsMock.mockResolvedValueOnce([existing]);
    const deletedAgentSession = sessionContractFixture({
      id: 'sess-orphaned',
      agent_id: 'agent-genuinely-deleted',
      status: 'done',
    });

    view.rerender(renderSessionMain(deletedAgentSession, callbacks));

    await waitFor(() => expect(loadAgentsMock).toHaveBeenCalledTimes(2));
    expect(loadAgentsMock).toHaveBeenNthCalledWith(2, { refresh: true });
    expect(await screen.findByTestId('deleted-agent-overlay')).toBeInTheDocument();
  });
});
