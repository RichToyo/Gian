// A session that runs on another Gian, opened while its Host was unreachable
// (a chat restored before the link was up, a Host asleep or restarting), reads
// its Agent's capabilities again once the Host link is ready: steering, the
// queue's Send now and the Agent's own modes come back without reopening it.

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadProxyCapabilities } from '../src/api.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionMain } from '../src/views/SessionMain.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';

const remote = vi.hoisted(() => ({ status: { status: 'offline' } as { status: string; reason?: string } }));

vi.mock('../src/api.js', () => {
  const never = () => new Promise<never>(() => {});
  return {
    loadChanged: never,
    loadProxyModels: never,
    loadProxyCapabilities: vi.fn(),
    loadSlashCommands: never,
    loadSessionSlashCommands: never,
    loadNativeConfig: never,
    loadAgents: async () => [],
  };
});

vi.mock('../src/remote-environments.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/remote-environments.js')>(),
  remoteRequest: async (path: string) => {
    if (path.endsWith('/status')) return remote.status;
    return new Promise(() => {});
  },
}));

const agentId = 'remote:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222';

function mirroredSession(): Session {
  return sessionContractFixture({
    id: 'mirrored-running',
    executor: 'claude',
    agent_id: agentId,
    status: 'running',
    approval_mode: null,
    turn_config: { permission_mode: 'acceptEdits' },
    remote_execution: {
      environment_id: 'studio', environment_name: 'Studio Mac', host_id: 'host',
      remote_session_id: 'remote', repository_id: 'repository', repository_name: 'gian',
    },
  });
}

/** What the Host reports for its Agent once it can be reached. */
const hostCapabilities = {
  configOptions: [{
    id: 'permission_mode', displayName: 'Permissions', binding: 'turn', role: 'approval_mode',
    control: 'select', required: false, defaultValue: 'default',
    choices: [
      { value: 'default', displayName: 'Ask before edits' },
      { value: 'acceptEdits', displayName: 'Edit automatically' },
    ],
  }],
  input: [{ type: 'text' }],
  slashCommands: [],
  capabilities: { 'turn.steer': 1 },
};

function renderMirrored() {
  const noop = vi.fn();
  const onSteer = vi.fn();
  const onQueueAdd = vi.fn();
  render(
    <LocaleProvider locale="en">
      <SessionMain
        session={mirroredSession()}
        workspace={undefined}
        items={[]}
        hydrated
        pending
        queue={[{ id: 'queue-1', text: 'queued follow-up' }]}
        workingTreeId={null}
        branch={null}
        onSend={noop}
        onSendSkill={noop}
        onStop={noop}
        onApprove={noop}
        onQueueAdd={onQueueAdd}
        onQueueRemove={noop}
        onQueueUpdate={noop}
        onQueueClear={noop}
        onQueueSendNow={noop}
        onSteer={onSteer}
        onSetMode={noop}
        onSetModel={noop}
        onSetEffort={noop}
        onSetServiceTier={noop}
        onSetNativeConfig={noop}
        onReopen={noop}
        onShowChanges={noop}
        onShowLastTurnChanges={noop}
      />
    </LocaleProvider>,
  );
  return { onSteer, onQueueAdd };
}

function queueDrawer() {
  const drawer = screen.getByText('queued follow-up').closest('.queue-drawer');
  expect(drawer).not.toBeNull();
  return within(drawer as HTMLElement);
}

describe('a mirrored session opened while its Host was unreachable', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    clearComposerCapabilityCaches();
    remote.status = { status: 'offline' };
    vi.mocked(loadProxyCapabilities).mockReset().mockRejectedValue(new Error('Host unreachable'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('steers, offers Send now and shows the Agent\'s mode once the Host link is ready', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { onSteer, onQueueAdd } = renderMirrored();
    await waitFor(() => expect(vi.mocked(loadProxyCapabilities)).toHaveBeenCalled());
    expect(queueDrawer().queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();

    // The Host comes back; the next status poll finds the link ready.
    vi.mocked(loadProxyCapabilities).mockResolvedValue(hostCapabilities as never);
    remote.status = { status: 'ready' };
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

    await waitFor(() => expect(queueDrawer().getByRole('button', { name: 'Send now' })).toBeInTheDocument());
    await waitFor(() => expect(document.querySelector('.cmp-approval-btn .name')).toHaveTextContent('Edit automatically'));
    typeInlineComposer(screen.getByRole('textbox'), 'also check the tests');
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(onSteer).toHaveBeenCalledWith('also check the tests', undefined);
    expect(onQueueAdd).not.toHaveBeenCalled();
  });
});
