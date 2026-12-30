// A first message that failed because nobody is signed in to the agent (v0.8.6):
// in the conversation it says so, with one way to the login; what the failure
// said itself stays behind a button.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Session, UserAgentStatus } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetSignedOutForTests } from '../src/agents/signed-out.js';
import { loadAgentDraftDefaults, loadAgents, loadProxyCapabilities, probeProxyRuntime } from '../src/api.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { TranscriptItem } from '../src/types.js';
import { SessionMain, type SessionMainProps } from '../src/views/SessionMain.js';
import { REFUSED, SIGNED_IN, SIGNED_OUT, defaultsOf, theAgent, type AgentName, type Recorded } from './fixtures/signed-out-answers.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { createOperationHarness } from './operation-test-utils.js';

vi.mock('../src/api.js', () => {
  const never = () => new Promise<never>(() => {});
  return {
    loadChanged: never, loadProxyModels: never, loadSlashCommands: never, loadSessionSlashCommands: never, loadNativeConfig: never,
    loadAgents: vi.fn(), loadProxyCapabilities: vi.fn(), loadAgentDraftDefaults: vi.fn(), probeProxyRuntime: vi.fn(),
  };
});

const workspace = { id: 'ws-1', name: 'shop', path: '/repo/shop' } as SessionMainProps['workspace'];
let answers: Record<AgentName, Recorded>;
let agents: UserAgentStatus[];
beforeEach(() => {
  vi.clearAllMocks();
  __resetSignedOutForTests();
  clearComposerCapabilityCaches();
  answers = { ...SIGNED_OUT };
  agents = [theAgent('zcode'), theAgent('pi'), theAgent('minimax')];
  const name = (id: string) => id.replace('agent-', '') as AgentName;
  vi.mocked(loadAgents).mockImplementation(async () => agents);
  vi.mocked(loadAgentDraftDefaults).mockImplementation(async pluginId => defaultsOf(pluginId) as never);
  vi.mocked(loadProxyCapabilities).mockImplementation(async (_, id) => ({ capabilities: {}, slashCommands: [], ...answers[name(id!)].list }) as never);
  vi.mocked(probeProxyRuntime).mockImplementation(async pluginId => answers[name(agents.find(one => one.pluginId === pluginId)!.id)].check as never);
});

const TEXT = 'Tidy the importer, please.';
const user = (extra: object = {}) => ({ id: 'u1', ts: 1_000, kind: 'user', text: TEXT, ...extra }) as unknown as TranscriptItem;
/** Pi: the turn failed. */
const piFailed = () => [user(), { id: 'e1', ts: 2_000, turn: 1, kind: 'error', text: REFUSED.pi } as unknown as TranscriptItem];
/** ZCode: the message was not taken, and can be sent again. */
const zcodeFailed = () => [user({ failed: true, sendRunId: 'run-1', sendRetry: { sessionId: 's-zcode', text: TEXT, exec: 'zcode' } })];
const sessionOf = (name: 'pi' | 'zcode', extra: Partial<Session> = {}) => sessionContractFixture({
  id: `s-${name}`, executor: theAgent(name).pluginId as never, agent_id: `agent-${name}`, workspace_id: 'ws-1',
  turn_config_options: SIGNED_OUT[name].list.configOptions as never, ...extra,
});

function show(name: 'pi' | 'zcode', { items = name === 'pi' ? piFailed() : zcodeFailed(), session = {}, ...props }: Partial<Omit<SessionMainProps, 'session'>> & { session?: Partial<Session> } = {}) {
  const harness = createOperationHarness();
  harness.store.startRun({ id: 'run-1', name: 'message.send', entityKey: 'session:s-zcode' } as never);
  harness.store.applyResult('run-1', false, REFUSED.zcode.message, undefined, REFUSED.zcode.code);
  const ways = { signIn: vi.fn(), newSession: vi.fn() };
  const noop = () => {};
  const callbacks = Object.fromEntries(['onSend', 'onSendSkill', 'onStop', 'onApprove', 'onQueueAdd', 'onQueueRemove', 'onQueueUpdate', 'onQueueClear', 'onQueueSendNow',
    'onSteer', 'onSetMode', 'onSetModel', 'onSetEffort', 'onSetServiceTier', 'onSetNativeConfig', 'onReopen', 'onShowChanges', 'onShowLastTurnChanges'].map(key => [key, noop]));
  const element = (now: TranscriptItem[]) => (
    <LocaleProvider locale="en">
      <SessionMain {...callbacks as unknown as SessionMainProps} session={sessionOf(name, session)} workspace={workspace} items={now} hydrated pending={false}
                   queue={[]} workingTreeId={null} branch={null} signedOutWays={ways} {...props} />
    </LocaleProvider>
  );
  const view = render(element(items), { wrapper: harness.wrapper });
  return { ways, ...view, show: (now: TranscriptItem[]) => view.rerender(element(now)) };
}
const notice = () => screen.findByTestId('signed-out-notice');
const none = async () => { await act(async () => {}); await waitFor(() => expect(loadAgents).toHaveBeenCalled()); await act(async () => {}); expect(screen.queryByTestId('signed-out-notice')).toBeNull(); expect(screen.queryByTestId('began-signed-out')).toBeNull(); };

describe('the first message, signed out', () => {
  it.each([['pi', 'Pi', REFUSED.pi], ['zcode', 'ZCode', REFUSED.zcode.message]] as const)('%s: one sentence, one button to the login, and the raw words behind another', async (name, shown, raw) => {
    const { ways } = show(name);
    const box = await notice();
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent(`Nobody is signed in to ${shown}.Sign in, then try again.`);
    expect(document.body).not.toHaveTextContent(raw);
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    fireEvent.click(within(box).getByRole('button', { name: 'Go to sign-in' }));
    expect(ways.signIn.mock.calls).toEqual([[`agent-${name}`]]);
    fireEvent.click(within(box).getByRole('button', { name: 'Show details' }));
    expect(screen.getByTestId('signed-out-details')).toHaveTextContent(raw);
    fireEvent.click(within(box).getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByTestId('signed-out-details')).toBeNull();
  });

  it('keeps the Retry of a message that was not taken', async () => {
    show('zcode');
    await notice();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows what the failure says until the agent has answered', async () => {
    let answer!: (list: never) => void;
    vi.mocked(loadProxyCapabilities).mockReturnValue(new Promise(resolve => { answer = resolve; }));
    show('pi');
    await none();
    expect(screen.getByText(REFUSED.pi)).toBeInTheDocument();
    await act(async () => answer(SIGNED_OUT.pi.list as never));
    await notice();
  });
});

describe('never more than is known', () => {
  it.each([
    ['somebody is signed in', () => { answers = SIGNED_IN; }],
    ['the list could not be read', () => { answers = { ...SIGNED_OUT, pi: { check: {}, list: { configOptions: [] } } }; }],
    ['the Host is offline', () => { vi.mocked(loadProxyCapabilities).mockRejectedValue(new TypeError('Failed to fetch')); }],
  ])('%s: what the failure says, as before', async (_, given) => {
    given();
    show('pi', { session: { turn_config_options: SIGNED_IN.pi.list.configOptions as never } });
    await none();
    expect(screen.getByText(REFUSED.pi)).toBeInTheDocument();
  });

  it('asks nothing where nothing failed, or while a turn runs', async () => {
    const { show: next } = show('zcode', { items: [user(), { id: 'a1', ts: 2_000, kind: 'assistant', text: 'Done.' } as unknown as TranscriptItem] });
    await none();
    expect(probeProxyRuntime).not.toHaveBeenCalled();
    next(zcodeFailed());
    await notice();
  });

  it('another agent’s failure is untouched, and it is asked nothing', async () => {
    agents = [{ ...theAgent('pi'), pluginId: 'kimi' } as UserAgentStatus];
    show('pi', { session: { executor: 'kimi' } });
    await none();
    expect(screen.getByText(REFUSED.pi)).toBeInTheDocument();
    expect(probeProxyRuntime).not.toHaveBeenCalled();
  });
});

describe('after the sign-in', () => {
  it.each(['pi', 'zcode'] as const)('%s: the notice goes on coming back, and the message can go into a new session', async name => {
    const { ways } = show(name);
    await notice();
    answers = SIGNED_IN;
    fireEvent.focus(window);
    const box = await screen.findByTestId('began-signed-out');
    expect(screen.queryByTestId('signed-out-notice')).toBeNull();
    expect(box).toHaveTextContent('This session began before the sign-in.It can’t go on. Send your message in a new one.');
    // One in here would fail again.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(within(box).getByRole('button', { name: 'Open in a new session' }));
    expect(ways.newSession).toHaveBeenCalledOnce();
    expect(ways.newSession.mock.calls[0]).toEqual([expect.objectContaining({ id: `s-${name}` }), TEXT]);
  });

  it('a session that has a model gets its failure and its Retry back', async () => {
    show('zcode', { session: { turn_config_options: SIGNED_IN.zcode.list.configOptions as never } });
    await notice();
    answers = SIGNED_IN;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTestId('signed-out-notice')).toBeNull());
    await none();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('an answer in the conversation is the end of it', async () => {
    const { show: next } = show('pi');
    await notice();
    next([...piFailed(), { id: 'u2', ts: 3_000, kind: 'user', text: 'Again' } as unknown as TranscriptItem, { id: 'a2', ts: 4_000, kind: 'assistant', text: 'Here I am.' } as unknown as TranscriptItem]);
    expect(screen.queryByTestId('signed-out-notice')).toBeNull();
    expect(screen.getByText(REFUSED.pi)).toBeInTheDocument();
  });
});
