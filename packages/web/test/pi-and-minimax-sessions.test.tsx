// A new and a running session of Pi and of MiniMax Code. `@gian/shared` counts
// both among the Agents with their own options once their connectors are in;
// before that it is told so here, so these rules hold either way.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigOption, Session, UserAgentStatus, Workspace } from '@gian/shared';
import { loadAgents, loadProxyCapabilities } from '../src/api.js';
import { Composer } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { NewSessionView } from '../src/views/new-session-view.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { createOperationHarness } from './operation-test-utils.js';

const MINIMAX = 'io.minimax.code';
const PI = 'works.earendil.pi';

vi.mock('@gian/shared', async () => {
  const actual = await vi.importActual<typeof import('@gian/shared')>('@gian/shared');
  return { ...actual, usesNativeExecutorConfig: (id: string) => id === 'io.minimax.code' || id === 'works.earendil.pi' || actual.usesNativeExecutorConfig(id) };
});
vi.mock('../src/api.js', () => ({
  loadAgents: vi.fn(),
  peekAgents: vi.fn(() => null),
  loadProxyCapabilities: vi.fn(),
  loadResolvedProxyCatalog: vi.fn(),
  loadSettings: vi.fn(async () => ({})),
  loadSessionSlashCommands: vi.fn(async () => []),
  loadNativeConfig: vi.fn(async () => null),
}));

function option(id: string, role: string, choices: Array<[string, string]>, extra: Partial<ConfigOption> = {}): ConfigOption {
  return {
    id, role, displayName: id, binding: 'turn', control: 'select', required: false, defaultValue: choices[0]![0],
    choices: choices.map(([value, displayName]) => ({ value, displayName })), ...extra,
  } as ConfigOption;
}
/** As their connectors list them. */
const PI_OPTIONS = [option('model', 'model', [['anthropic/one', 'One']]), option('thinking', 'effort', [['medium', 'medium'], ['high', 'high']])];
const MINIMAX_OPTIONS = [
  option('model', 'model', [['m3', 'M3']]),
  option('permissionMode', 'approval_mode', [['default', 'Ask for changes'], ['yolo', 'Full access']], { modeKind: 'provider-native' } as Partial<ConfigOption>),
];
const capabilities = (configOptions: ConfigOption[]) => ({ catalogRevision: 'r1', configOptions, slashCommands: [], input: [], actions: [], capabilities: {} }) as never;

function agent(pluginId: string, name: string): UserAgentStatus {
  const defaults = { model: '', thinking: '', mode: '', options: {} };
  return {
    id: 'a1', name, pluginId, proxy: null, proxyName: name, cliPath: '/bin/cli', defaults, ready: true,
    cli: { state: 'ready', path: '/bin/cli', version: '1.0.0', source: 'path' },
    plugin: { state: 'ready', path: null, version: '0.1.0', source: 'github-release', defaults }, runtimeProfile: null, officialInstallUrl: '',
  } as UserAgentStatus;
}

/** What stands in the message box's option row, by test id. */
const chips = () => [...document.querySelectorAll('[data-testid^="ns-"][data-testid$="-chip"], [data-testid^="composer-"][data-testid$="-chip"], [data-testid^="composer-native"]')]
  .map(chip => chip.getAttribute('data-testid')).filter(id => id !== 'ns-workspace-chip');

beforeEach(() => {
  localStorage.clear();
  clearComposerCapabilityCaches();
  vi.mocked(loadProxyCapabilities).mockReset();
});

describe('a new session', () => {
  const show = (pluginId: string, name: string) => {
    vi.mocked(loadAgents).mockResolvedValue([agent(pluginId, name)]);
    const onCreate = vi.fn();
    const { wrapper } = createOperationHarness();
    render(
      <LocaleProvider locale="en">
        <NewSessionView workspaces={[{ id: 'ws-1', name: 'Alpha', path: '/tmp/a', sort_order: 0 } as Workspace]} onNewWorkspace={vi.fn()} onCreate={onCreate} onCancel={vi.fn()} creating={false} />
      </LocaleProvider>, { wrapper });
    return onCreate;
  };
  const start = async () => {
    typeInlineComposer(screen.getByTestId('ns-message-input'), 'look around');
    await userEvent.click(screen.getByTestId('ns-send'));
  };

  it('with Pi shows no option before Pi has listed any, and none it doesn’t list', async () => {
    let answer!: (value: never) => void;
    vi.mocked(loadProxyCapabilities).mockReturnValue(new Promise(resolve => { answer = resolve; }));
    const onCreate = show(PI, 'Pi');
    expect(await screen.findByTestId('ns-agent-picker')).toHaveTextContent('Pi');
    await waitFor(() => expect(loadProxyCapabilities).toHaveBeenCalled());
    expect(chips()).toEqual([]);

    answer(capabilities(PI_OPTIONS));
    await waitFor(() => expect(chips()).toEqual(['ns-model-chip', 'ns-thinking-chip']));
    await start();
    expect(onCreate).toHaveBeenCalledOnce();
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executor: PI, firstMessage: 'look around' });
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('approvalMode');
  });

  it('with Pi and nothing set up in it has no options at all', async () => {
    vi.mocked(loadProxyCapabilities).mockResolvedValue(capabilities([]));
    const onCreate = show(PI, 'Pi');
    await screen.findByTestId('ns-agent-picker');
    await waitFor(() => expect(loadProxyCapabilities).toHaveBeenCalled());
    await start();
    expect(chips()).toEqual([]);
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('approvalMode');
  });

  it('with MiniMax Code offers its own modes by its own names, and sends none of Gian’s', async () => {
    vi.mocked(loadProxyCapabilities).mockResolvedValue(capabilities(MINIMAX_OPTIONS));
    const onCreate = show(MINIMAX, 'MiniMax Code');
    await waitFor(() => expect(screen.getByTestId('ns-mode-chip')).toHaveTextContent('Ask for changes'));
    await userEvent.click(screen.getByTestId('ns-mode-chip'));
    expect((await screen.findAllByRole('menuitemradio')).map(item => item.textContent)).toEqual(['Ask for changes', 'Full access']);
    await userEvent.keyboard('{Escape}');
    await start();
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('approvalMode');
  });
});

describe('a running session', () => {
  const show = (executor: string) => {
    const noop = vi.fn();
    const session = {
      id: `s-${executor}`, name: 'One', type: 'coding', workspace_id: 'w', executor, model: null, approval_mode: null, thinking_effort: null, active_channel: 'web',
      status: 'idle', archived: 0, native_session_id: 'n', service_tier: null, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [],
    } as unknown as Session;
    render(
      <LocaleProvider locale="en">
        <Composer session={session} onSend={noop} onSendSkill={noop} onStop={noop} onQueueAdd={noop} onSetMode={noop} onSetModel={noop} onSetEffort={noop} disabled={false} running={false} />
      </LocaleProvider>);
  };

  it('with Pi has no mode, with or without its options', async () => {
    vi.mocked(loadProxyCapabilities).mockResolvedValue(capabilities(PI_OPTIONS));
    show(PI);
    await waitFor(() => expect(chips()).toEqual(['composer-model-chip', 'composer-thinking-chip']));
    expect(screen.queryByText(/ask for approval|plan mode/i)).toBeNull();
  });

  it('with Pi has no option at all when it lists none', async () => {
    vi.mocked(loadProxyCapabilities).mockResolvedValue(capabilities([]));
    show(PI);
    await waitFor(() => expect(loadProxyCapabilities).toHaveBeenCalled());
    expect(chips()).toEqual([]);
    expect(screen.getByTestId('composer-agent-icon')).toHaveAttribute('data-tip', 'Pi');
  });

  it('with MiniMax Code shows its own mode', async () => {
    vi.mocked(loadProxyCapabilities).mockResolvedValue(capabilities(MINIMAX_OPTIONS));
    show(MINIMAX);
    await waitFor(() => expect(screen.getByTestId('composer-mode-chip')).toHaveTextContent('Ask for changes'));
  });
});
