// The one list of official Agents (src/agents/official-agents.ts) and what the
// pages make of it: logos, names, sign-in, options, usage, connectors.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfficialQuotaAccount, Session, UserAgentStatus } from '@gian/shared';
import { AgentDefaultsTab } from '../src/agents/AgentDefaultsTab.js';
import { AgentHomeTab } from '../src/agents/AgentHomeTab.js';
import { AgentUsageTab } from '../src/agents/AgentUsageTab.js';
import { canLogInHere } from '../src/agents/login-support.js';
import { agentName, officialAgent } from '../src/agents/official-agents.js';
import { loadProxyCapabilities } from '../src/api.js';
import { builtInAgentLogo } from '../src/components/agent-logos.js';
import { ChatContextPanel } from '../src/components/ChatContextPanel.js';
import { DeletedAgentDialog } from '../src/components/DeletedAgentDialog.js';
import { SessionStatusBody } from '../src/components/SessionStatus.js';
import { coverage } from '../src/connectors8/connectors-adapter.js';
import { agentRowState } from '../src/getting-started/GettingStarted.js';
import { AgentMark } from '../src/menubar/identity.js';
import { buildQuotaRow } from '../src/menubar/quota-row.js';
import { buildQuotaAccountView } from '../src/menubar/quota-state.js';
import { registry } from '../src/operations/registry.js';
import '../src/operations/session.js';
import { agentLook } from '../src/transcript/authors.js';
import type { AgentSpawnItem } from '../src/types.js';
import { renderWithOperations } from './operation-test-utils.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';

vi.mock('../src/api.js', async () => ({
  ...await vi.importActual<typeof import('../src/api.js')>('../src/api.js'),
  loadProxyCapabilities: vi.fn(),
}));

const IDS = ['claude', 'codex', 'kimi', 'grok', 'ai.deepseek.harness', 'com.zhipu.zcode', 'io.gian.antigravity', 'io.minimax.code', 'works.earendil.pi'];
const MINIMAX = 'io.minimax.code';
const PI = 'works.earendil.pi';

function agent(pluginId: string, overrides: Partial<UserAgentStatus> = {}): UserAgentStatus {
  const defaults = { model: '', thinking: '', mode: '', options: {} };
  return {
    id: 'a1', name: 'My agent', pluginId, proxy: null, proxyName: '', cliPath: null, ready: true, enabled: true,
    home: { kind: 'custom', path: '/home/an agent' }, defaults,
    cli: { state: 'ready', path: '/bin/cli', version: '1.0.0', source: 'path' },
    plugin: { state: 'ready', path: null, version: '0.1.0', source: 'github-release', defaults },
    runtimeProfile: null, officialInstallUrl: '', ...overrides,
  } as UserAgentStatus;
}

describe('the one list', () => {
  it('has both logos of every agent in the Host, and none the Host lacks', () => {
    const session = join(__dirname, '../../host-go/internal/session');
    const files = Object.fromEntries([...readFileSync(join(session, 'assets.go'), 'utf8')
      .match(/proxyLogoFileBase = map\[string\]string\{([^}]*)\}/)![1]!.matchAll(/"([^"]+)":\s*"([^"]+)"/g)].map(match => [match[1], match[2]]));
    expect(Object.keys(files).sort()).toEqual([...IDS].sort());
    for (const id of IDS) {
      expect(builtInAgentLogo(id)).toEqual({ light: `/api/proxies/${id}/logo/light`, dark: `/api/proxies/${id}/logo/dark` });
      for (const variant of ['light', 'dark']) expect(existsSync(join(session, `assets/logos/${files[id]}-${variant}.png`)), `${id} ${variant}`).toBe(true);
    }
    expect(builtInAgentLogo('com.example.custom')).toBeNull();
  });

  it.each([['pi', PI], ['zcode', 'com.zhipu.zcode'], ['agy', 'io.gian.antigravity'], ['cc-proxy', 'claude'], ['dsh', 'ai.deepseek.harness'], [MINIMAX, MINIMAX]])(
    'draws the logo of %s in the menu bar as everywhere else', (id, canonical) => {
      const { container } = render(<AgentMark pluginId={id} size={16} />);
      expect([...container.querySelectorAll('img')].map(image => image.getAttribute('src')))
        .toEqual([`/api/proxies/${canonical}/logo/light`, `/api/proxies/${canonical}/logo/dark`]);
    });

  it('names each agent’s own helper after it, never after another', () => {
    expect([...IDS, 'com.example.custom'].map(agentName)).toEqual([
      'Claude', 'Codex', 'Kimi', 'Grok', 'DeepSeek', 'ZCode', 'Antigravity', 'MiniMax Code', 'Pi', 'com.example.custom']);
    const helper = { kind: 'agent-spawn', id: 'x', provider: MINIMAX, description: 'Look around', status: 'done', startedAt: 1, updatedAt: 2, ts: 1, turn: 1 };
    render(<ChatContextPanel target={{ kind: 'agent', id: '1:agent-spawn:x', sessionId: 's' }} items={[helper as unknown as AgentSpawnItem]} onClose={() => {}} />);
    expect(screen.getByText('MiniMax Code')).toBeInTheDocument();
    expect(screen.queryByText('Kimi')).toBeNull();
  });
});

// The Host sends a session without its agent's name, only with the id.
describe('the agent of a session', () => {
  it('has a name a person knows, whatever its id looks like', () => {
    expect([...IDS, 'gemini'].map(executor => agentLook({ executor }).name)).toEqual([
      'Claude', 'Codex', 'Kimi', 'Grok', 'DeepSeek', 'ZCode', 'Antigravity', 'MiniMax Code', 'Pi', 'Gemini']);
    expect(agentLook({ executor: PI, agent_name: 'Pi (work)' }).name).toBe('Pi (work)');
  });

  it('is named in the Status tab', () => {
    renderWithOperations(<SessionStatusBody session={sessionContractFixture({ id: 's', executor: MINIMAX, agent_name: null })} items={[]} job={null} onShowLastTurn={vi.fn()} />);
    expect(screen.getByTestId('status-overview')).toHaveTextContent('MiniMax Code');
    expect(document.body).not.toHaveTextContent(MINIMAX);
  });

  it('is named where another one has to be chosen', () => {
    renderWithOperations(<DeletedAgentDialog session={sessionContractFixture({ id: 's', executor: PI, agent_name: 'Old' })} agents={[]} busy={false} sessionBusy={false} error="" onSelect={vi.fn()} onLater={vi.fn()} />);
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Choose an existing Pi Agent');
  });
});

describe('Gian’s ask, plan and auto', () => {
  const message = (operation: string, executor: string) => (registry.get(operation)!.buildMessage!(
    { workspaceId: 'w', executor, name: 'n', approvalMode: 'ask' }) as Record<string, unknown>).approval_mode;

  it.each(['session.create', 'session.fork'])('%s sends them only to agents that know them', operation => {
    for (const id of ['claude', 'codex', 'com.zhipu.zcode']) expect(message(operation, id), id).toBe('ask');
    for (const id of ['kimi', 'grok', 'dsh', MINIMAX, PI, 'pi']) expect(message(operation, id), id).toBeUndefined();
  });
});

describe('Home & login', () => {
  const show = (pluginId: string, onLogin?: () => void) => renderWithOperations(<AgentHomeTab agent={agent(pluginId)} onLogin={onLogin} />);

  it('opens a login from Gian for the agents whose CLI has one, by their id alone', () => {
    expect(IDS.filter(id => canLogInHere(agent(id)))).toEqual(['claude', 'codex', 'kimi', 'grok', 'com.zhipu.zcode', MINIMAX]);
    expect(canLogInHere(agent(MINIMAX, { home: null }))).toBe(false);
  });

  it('has one Log in for MiniMax Code and ZCode, which asks for the account, and no commands beside it', () => {
    for (const id of [MINIMAX, 'com.zhipu.zcode']) {
      const { container, unmount } = show(id, vi.fn());
      expect(screen.getByTestId('agent-login')).toBeEnabled();
      expect(screen.getByText('Asks which account, then opens its login in a terminal with this agent’s HOME.')).toBeInTheDocument();
      expect(container.querySelector('code')).toBeNull();
      expect(screen.queryByText(/MCODE_PROVIDER_API_KEY as a secret and MCODE_REGION/) !== null).toBe(id === MINIMAX);
      unmount();
    }
  });

  it('says that Pi is signed in and set up in Pi itself, and has no button for it', () => {
    show(PI);
    const row = screen.getByTestId('agent-login-itself');
    expect(row).toHaveTextContent('Pi is signed in and gets its models in Pi itself.');
    expect(row.querySelector('code')).toHaveTextContent("PI_CODING_AGENT_DIR='/home/an agent' '/bin/cli'");
    expect(screen.queryByTestId('agent-login')).toBeNull();
  });

  it('says none of that for an agent from before', () => {
    show('claude', vi.fn());
    expect(screen.getByText('Opens the provider’s own login in a terminal with this agent’s HOME.')).toBeInTheDocument();
    expect(screen.queryByText(/which account|MCODE/)).toBeNull();
    expect(screen.queryByTestId('agent-login-itself')).toBeNull();
  });
});

describe('Defaults', () => {
  const option = (id: string, role: string, choices: string[]) => ({
    id, role, displayName: id, binding: 'turn', control: 'select', required: false, defaultValue: choices[0],
    choices: choices.map(value => ({ value, displayName: value })),
  });
  const show = (pluginId: string, configOptions: unknown[]) => {
    vi.mocked(loadProxyCapabilities).mockResolvedValue({ capabilities: {}, configOptions, slashCommands: [], actions: [] } as never);
    renderWithOperations(<AgentDefaultsTab agent={agent(pluginId)} proxyReady onSetDefaults={vi.fn(async () => true)} />);
  };
  const names = () => screen.queryAllByRole('combobox').map(select => select.getAttribute('aria-label'));
  beforeEach(() => vi.mocked(loadProxyCapabilities).mockReset());

  it('has no Mode for Pi, and a model or a thinking level only when Pi lists them', async () => {
    show(PI, [option('model', 'model', ['anthropic/one'])]);
    await waitFor(() => expect(names()).toEqual(['Model']));
  });

  it('says where Pi gets its models when it lists none', async () => {
    show(PI, []);
    expect(await screen.findByText('Pi lists its models here once they are set up in Pi itself.')).toBeInTheDocument();
    expect(names()).toEqual([]);
  });

  it('calls two modes of one agent by their own names', async () => {
    const mode = { ...option('mode', 'mode', ['default', 'plan']), role: undefined, displayName: 'Mode' };
    show(MINIMAX, [mode, { ...option('permissionMode', 'approval_mode', ['default', 'auto']), displayName: 'Permission mode' }]);
    await waitFor(() => expect(names().slice(2)).toEqual(['Permission mode', 'Mode']));
  });

  it('says that MiniMax Code lists its options once it is signed in, and keeps the rows of the others', async () => {
    show(MINIMAX, []);
    expect(await screen.findByText('MiniMax Code lists its options here once it is signed in.')).toBeInTheDocument();
    expect(names()).toHaveLength(3);
  });

  it('says nothing new for an agent from before', async () => {
    show('kimi', []);
    await waitFor(() => expect(loadProxyCapabilities).toHaveBeenCalled());
    expect(screen.getByText(/Used for new sessions with this agent/)).toBeInTheDocument();
    expect(names()).toHaveLength(3);
  });
});

describe('Usage', () => {
  const show = (pluginId: string) => renderWithOperations(
    <AgentUsageTab agent={agent(pluginId)} quota={{ asOf: 1, accounts: [] }} read refreshing={new Set()} onRefresh={vi.fn()} />);

  it.each([[MINIMAX, 'MiniMax Code'], [PI, 'Pi']])('doesn’t promise quota windows for %s, which reports none', (id, name) => {
    show(id);
    expect(screen.getByText(`${name} doesn’t tell Gian how much of a plan is used.`)).toBeInTheDocument();
    expect(screen.queryByText(/once this agent is signed in/)).toBeNull();
  });

  it('still does for one that reports them', () => {
    show('claude');
    expect(screen.getByText(/quota windows show here once this agent is signed in/)).toBeInTheDocument();
  });
});

// The Host lists every agent with a CLI, and one without usage as not checked
// yet. Asking it again answers 501 CAPABILITY_NOT_SUPPORTED every time.
describe('an agent that reports no usage', () => {
  const NONE = ['ai.deepseek.harness', 'com.zhipu.zcode', MINIMAX, PI];
  const account = (pluginId: string, more: Partial<OfficialQuotaAccount> = {}): OfficialQuotaAccount => ({
    source: 'cli', accountKey: `${pluginId}:a1`, agentIds: ['a1'], pluginId, label: 'My agent', eligibility: 'unverified', status: 'unverified',
    fetchedAt: null, freshness: 'none', error: null, windows: [], balances: [], ...more } as OfficialQuotaAccount);

  it('has nothing to refresh in the menu bar', () => {
    expect(IDS.filter(id => !buildQuotaAccountView(account(id), new Map()).refreshable)).toEqual(NONE);
    expect(IDS.filter(id => !buildQuotaRow(account(id)).refreshable)).toEqual(NONE);
    expect(buildQuotaAccountView(account(PI), new Map()).unavailableReason).toBe('Not supported');
    expect(buildQuotaAccountView(account('codex'), new Map()).unavailableReason).toBe('Not checked yet');
  });

  it.each(NONE)('says so on its Usage tab, without a button: %s', id => {
    renderWithOperations(<AgentUsageTab agent={agent(id)} quota={{ asOf: 1, accounts: [account(id)] }} read refreshing={new Set()} onRefresh={vi.fn()} />);
    expect(screen.getByText('No usage here')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows what it reports as soon as it does', () => {
    const windows = [{ id: 'week', label: 'Week', usedRatio: 0.4, remainingRatio: 0.6, resetAt: null, windowDurationMinutes: null }];
    renderWithOperations(<AgentUsageTab agent={agent(PI)} quota={{ asOf: 1, accounts: [account(PI, { status: 'ready', eligibility: 'eligible', freshness: 'fresh', fetchedAt: 1, windows } as never)] }} read refreshing={new Set()} onRefresh={vi.fn()} />);
    expect(screen.getByText('Week')).toBeInTheDocument();
  });

  it('is ready in the first steps at once, not after half a minute of waiting for a check nobody makes', () => {
    const state = (id: string) => agentRowState(agent(id), { asOf: 1, accounts: [account(id)] });
    expect(IDS.filter(id => state(id) === 'ready')).toEqual(NONE);
    expect(state('codex')).toBe('checking');
  });
});

describe('Connectors', () => {
  it('doesn’t count a session of Pi among those that get the tools', () => {
    const session = (id: string, executor: string) => ({ id, executor, archived: 0, type: 'coding' }) as Session;
    const { coding, without, sessions } = coverage([], [], [session('one', 'codex'), session('two', PI), session('three', MINIMAX)]);
    expect(coding.map(entry => entry.id)).toEqual(['one', 'three']);
    expect(sessions).toBe(2);
    expect(without).toEqual(['Pi']);
  });
});

it('knows an agent by any id the Host sends, and nobody by none', () => {
  expect(officialAgent(' pi ')?.pluginId).toBe(PI);
  for (const nobody of [null, undefined, '', 'constructor', '__proto__']) expect(officialAgent(nobody)).toBeNull();
});
