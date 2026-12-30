// The Agents page of an agent nobody is signed in to (v0.8.6), and the way there
// from a conversation.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { UserAgentStatus } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetSignedOutForTests } from '../src/agents/signed-out.js';
import { invalidateAgentCache } from '../src/api.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { AgentsView } from '../src/views/AgentsView.js';
import { __resetKeptStateForTests } from '../src/workbench/kept-state.js';
import type { GianWs } from '../src/ws.js';
import { REFUSED, SIGNED_IN, SIGNED_OUT, defaultsOf, theAgent, type AgentName, type Recorded } from './fixtures/signed-out-answers.js';
import { renderWithOperations } from './operation-test-utils.js';
import { bootApp, resetApp, searchRow } from './window-app.js';

vi.mock('../src/components/Terminal.js', () => ({ Terminal: () => <div data-testid="login-screen" /> }));

const NAMES: AgentName[] = ['zcode', 'minimax', 'pi'];
const claude = { ...theAgent('pi'), id: 'agent-claude', name: 'Claude Code', pluginId: 'claude', proxy: 'claude' } as UserAgentStatus;
let answers: Record<AgentName, Recorded>;
let agents: UserAgentStatus[];
/** What the Host says about them; undefined for everything else. */
function answer(url: string): unknown {
  const path = decodeURIComponent(url.split('?')[0]!);
  if (path === '/api/agents') return { agents };
  if (path === '/api/agents/official-quota') return { asOf: Date.now(), accounts: [] };
  const [, plugin, what] = /^\/api\/prox(?:y|ies)\/([^/]+)\/(.+)$/.exec(path) ?? [];
  const name = NAMES.find(one => theAgent(one).pluginId === plugin);
  if (what === 'draft-defaults') return defaultsOf(plugin!);
  if (what === 'runtime/probe') return name ? answers[name].check : {};
  if (what === 'capabilities') return { capabilities: {}, slashCommands: [], ...(name ? answers[name].list : {}) };
  return undefined;
}
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
beforeEach(() => {
  localStorage.clear();
  invalidateAgentCache();
  __resetSignedOutForTests();
  __resetKeptStateForTests();
  __resetFeedback();
  answers = { ...SIGNED_OUT };
  agents = [...NAMES.map(name => theAgent(name)), claude];
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); clearScopeMemory(); resetApp(); });

describe('the Agents page', () => {
  function open(ws?: GianWs) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => json(answer(String(input)) ?? {})));
    renderWithOperations(<AgentsView {...(ws ? { ws } : {})} />);
  }
  const state = (name: string) => screen.getByTestId(`agent-status-agent-${name}`).getAttribute('aria-label');
  const states = () => [...NAMES, 'claude'].map(state);
  const pick = async (name: string) => fireEvent.click(await screen.findByTestId(`agent-row-agent-${name}`));
  const ws = () => ({ send: vi.fn(), subscribe: vi.fn(() => () => {}), onState: vi.fn(() => () => {}), onMessage: vi.fn(() => () => {}) }) as unknown as GianWs;

  it('says it in the list and on the agent’s own page, with the login beside it', async () => {
    open(ws());
    await screen.findByTestId('agent-row-agent-zcode');
    await waitFor(() => expect(states()).toEqual(['Not signed in', 'Not signed in', 'Not signed in', 'Ready']));
    await pick('zcode');
    const line = await screen.findByTestId('agent-signed-out');
    expect(line).toHaveTextContent('Nobody is signed in to ZCode.');
    for (const tab of ['defaults', 'usage', 'launch']) {
      fireEvent.click(screen.getByTestId(`agent-tab-${tab}`));
      expect(screen.getAllByTestId('agent-signed-out')).toHaveLength(1);
    }
    // Home & login has the login itself.
    fireEvent.click(screen.getByTestId('agent-tab-home'));
    expect(screen.queryByTestId('agent-signed-out')).toBeNull();
    fireEvent.click(screen.getByTestId('agent-tab-launch'));

    fireEvent.click(within(screen.getByTestId('agent-signed-out')).getByRole('button', { name: 'Sign in' }));
    const question = await screen.findByRole('dialog', { name: 'Log in to ZCode' });
    fireEvent.click(within(question).getByRole('radio', { name: 'Leave it to ZCode' }));
    fireEvent.click(within(question).getByRole('button', { name: 'Log in' }));
    answers = SIGNED_IN;
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Log in to ZCode' })).getByRole('button', { name: 'Close terminal' }));
    await waitFor(() => expect(state('zcode')).toBe('Ready'));
    expect(screen.queryByTestId('agent-signed-out')).toBeNull();
  });

  it('leads to Home & login for Pi, where the command is', async () => {
    open(ws());
    await pick('pi');
    fireEvent.click(within(await screen.findByTestId('agent-signed-out')).getByRole('button', { name: 'Go to sign-in' }));
    expect(screen.getByTestId('agent-tab-home')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('agent-home-tab')).toHaveTextContent('PI_CODING_AGENT_DIR=');
    expect(screen.queryByTestId('agent-signed-out')).toBeNull();
  });

  it('signed in: Ready, and not a word more', async () => {
    answers = SIGNED_IN;
    open(ws());
    await pick('zcode');
    await waitFor(() => expect(states()).toEqual(['Ready', 'Ready', 'Ready', 'Ready']));
    await act(async () => {});
    expect(states()).toEqual(['Ready', 'Ready', 'Ready', 'Ready']);
    expect(screen.queryByTestId('agent-signed-out')).toBeNull();
  });

  it('says nothing while it is being asked', async () => {
    let done = () => {};
    const waiting = new Promise<void>(resolve => { done = resolve; });
    open(ws());
    const reads = fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => { if (/capabilities|probe/.test(String(input))) await waiting; return reads(input); }));
    await pick('pi');
    await waitFor(() => expect(screen.getByTestId('agent-tab-launch')).toHaveAttribute('aria-pressed', 'true'));
    await act(async () => {});
    expect(states()).toEqual(['Ready', 'Ready', 'Ready', 'Ready']);
    expect(screen.queryByTestId('agent-signed-out')).toBeNull();
    await act(async () => { done(); });
    await screen.findByTestId('agent-signed-out');
  });

  it('one that is off or has another trouble says that', async () => {
    agents = [theAgent('zcode', { enabled: false }), theAgent('minimax', { ready: false, cli: { state: 'missing', path: null, version: null, source: null } as never }), theAgent('pi'), claude];
    open(ws());
    await screen.findByTestId('agent-row-agent-pi');
    await waitFor(() => expect(state('pi')).toBe('Not signed in'));
    expect(state('zcode')).toBe('Off');
    expect(['Ready', 'Not signed in']).not.toContain(state('minimax'));
  });
});

describe('from a conversation, in the app', () => {
  const event = (event: string, data: object, call: string) => ({ session_id: 'alpha', turn: 1, call_id: call, event, ts: 1_766_000_000_000, data });
  const boot = () => bootApp({
    sessions: [{ id: 'alpha', executor: 'works.earendil.pi' as never, agent_id: 'agent-pi', turn_config_options: SIGNED_OUT.pi.list.configOptions as never }],
    answer: url => (url.startsWith('/api/sessions/alpha/events')
      ? { events: [event('user_message', { text: 'Tidy the importer' }, 'u'), event('session_error', { message: REFUSED.pi }, 'e')], hasMore: false, nextCursor: null }
      : answer(url)),
  });
  beforeEach(() => { localStorage.setItem('gian.gettingStarted.hidden', '1'); });

  it('leads to this agent’s Home & login, whatever was open there, and later into a new session', async () => {
    const { user } = await boot();
    await user.click(await searchRow(user, 'Session alpha'));
    await user.click(within(await screen.findByTestId('signed-out-notice')).getByRole('button', { name: 'Go to sign-in' }));
    expect(await screen.findByTestId('agent-home-tab')).toHaveTextContent('PI_CODING_AGENT_DIR=');
    expect(screen.getByTestId('agent-row-agent-pi')).toHaveAttribute('aria-current');

    await user.click(await searchRow(user, 'Session alpha'));
    answers = SIGNED_IN;
    fireEvent.focus(window);
    await user.click(within(await screen.findByTestId('began-signed-out')).getByRole('button', { name: 'Open in a new session' }));
    expect(await screen.findByTestId('ns-message-input')).toHaveTextContent('Tidy the importer');
    await waitFor(() => expect(screen.getByTestId('ns-agent-picker')).toHaveTextContent('Pi'));
    expect(screen.getByTestId('ns-workspace-chip')).toHaveTextContent('shop');
  });
});
