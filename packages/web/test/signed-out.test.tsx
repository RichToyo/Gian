// Whether nobody is signed in to an agent (v0.8.6): only what the agent itself
// says for its own HOME and settings counts, and unknown is never called signed out.
import { act, fireEvent, renderHook, waitFor } from '@testing-library/react';
import type { UserAgentStatus } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAgentDraftDefaults, loadAgents, loadProxyCapabilities, probeProxyRuntime } from '../src/api.js';
import { __resetSignedOutForTests, agentAskedFor, canTellSignedOut, checkSignedOut, nobodySignedIn, refusedSignedOut, rememberAskedFor, useBeganSignedOut, useSignedOut, type CheckCli } from '../src/agents/signed-out.js';
import { SIGNED_IN, SIGNED_OUT, ZCODE_SIGNED_IN_WITHOUT_ITS_FILE, ZCODE_WITH_ITS_FILE_ONLY, defaultsOf, theAgent, type AgentName, type Recorded } from './fixtures/signed-out-answers.js';
import { createOperationHarness } from './operation-test-utils.js';

vi.mock('../src/api.js', () => ({ loadAgentDraftDefaults: vi.fn(), loadAgents: vi.fn(), loadProxyCapabilities: vi.fn(), probeProxyRuntime: vi.fn() }));

const NAMES: AgentName[] = ['minimax', 'zcode', 'pi'];
let answers: Record<AgentName, Recorded>;
const nameOf = (id: string) => id.replace('agent-', '') as AgentName;
const nameOfPlugin = (pluginId: string) => NAMES.find(name => theAgent(name).pluginId === pluginId)!;

beforeEach(() => {
  vi.clearAllMocks();
  __resetSignedOutForTests();
  answers = { ...SIGNED_OUT };
  vi.mocked(loadAgentDraftDefaults).mockImplementation(async pluginId => defaultsOf(pluginId) as never);
  vi.mocked(loadProxyCapabilities).mockImplementation(async (_, agentId) => answers[nameOf(agentId!)].list as never);
  vi.mocked(probeProxyRuntime).mockImplementation(async pluginId => answers[nameOfPlugin(pluginId)].check as never);
  vi.mocked(loadAgents).mockImplementation(async () => NAMES.map(name => theAgent(name)));
});
afterEach(() => { vi.useRealTimers(); });

const checkCli: CheckCli = (pluginId, path) => probeProxyRuntime(pluginId, path);
const says = (name: AgentName, overrides: Partial<UserAgentStatus> = {}) => nobodySignedIn(theAgent(name, overrides), checkCli);
const offline = () => {
  vi.mocked(loadAgentDraftDefaults).mockRejectedValue(new TypeError('Failed to fetch'));
  vi.mocked(loadProxyCapabilities).mockRejectedValue(new TypeError('Failed to fetch'));
};

describe('nobodySignedIn', () => {
  it.each(NAMES)('%s: signed out', async name => {
    expect(await says(name)).toBe(true);
  });
  it.each(NAMES)('%s: signed in', async name => {
    answers = SIGNED_IN;
    expect(await says(name)).toBe(false);
  });

  it('another HOME: only Pi’s own list is read with it, so the others stay unknown', async () => {
    const home = { kind: 'custom', path: '/home/sample/work' } as const;
    expect(await Promise.all(NAMES.map(name => says(name, { home })))).toEqual([false, false, true]);
    expect(probeProxyRuntime).not.toHaveBeenCalled();
    answers = SIGNED_IN;
    expect(await says('pi', { home })).toBe(false);
  });
  it('a usual HOME nobody knows is no usual HOME', async () => {
    vi.mocked(loadAgentDraftDefaults).mockResolvedValue({ name: '', cliPath: null, home: { kind: 'unavailable' } } as never);
    expect(await Promise.all(NAMES.map(name => says(name)))).toEqual([false, false, true]);
  });
  it('a key of its own in the settings: the check knows nothing of it', async () => {
    const launch = { supported: true, customArgs: [], env: [], customEnv: {}, secretEnvKeys: ['MCODE_PROVIDER_API_KEY'] } as unknown as UserAgentStatus['launch'];
    expect([await says('minimax', { launch }), await says('zcode', { launch })]).toEqual([false, false]);
    expect(probeProxyRuntime).not.toHaveBeenCalled();
  });
  it('the check fails, or finds another trouble: unknown', async () => {
    expect(await Promise.all((['minimax', 'zcode'] as const).map(name => nobodySignedIn(theAgent(name), async () => null)))).toEqual([null, null]);
    const other: CheckCli = async () => ({ readinessIssue: { code: 'RUNTIME_VERSION_UNSUPPORTED', message: '', repairable: true } }) as never;
    expect(await Promise.all((['minimax', 'zcode'] as const).map(name => nobodySignedIn(theAgent(name), other)))).toEqual([false, false]);
  });
  it('its list could not be read, or the Host is not there: unknown', async () => {
    // What a list without a revision has is no answer of the agent.
    answers = { ...SIGNED_OUT, pi: { check: {}, list: { configOptions: [] } }, zcode: { ...SIGNED_OUT.zcode, list: { configOptions: [] } } };
    expect([await says('pi'), await says('zcode')]).toEqual([null, null]);
    offline();
    expect(await Promise.all(NAMES.map(name => says(name)))).toEqual([null, null, null]);
  });
  it('ZCode needs both: its check looks for a file, and its list for a model', async () => {
    answers = { ...SIGNED_OUT, zcode: ZCODE_SIGNED_IN_WITHOUT_ITS_FILE };
    expect(await says('zcode')).toBe(false);
    answers = { ...SIGNED_OUT, zcode: ZCODE_WITH_ITS_FILE_ONLY };
    expect(await says('zcode')).toBe(false);
  });
  it('one that is off, not installed or another agent is asked nothing', async () => {
    expect(await says('pi', { enabled: false })).toBeNull();
    expect(canTellSignedOut(theAgent('pi', { ready: false }))).toBe(false);
    expect(canTellSignedOut(theAgent('pi', { cli: { state: 'missing', path: null, version: null, source: null } as never }))).toBe(false);
    expect(['claude', 'codex', 'kimi', 'grok', 'ai.deepseek.harness', 'io.gian.antigravity'].filter(pluginId => canTellSignedOut(theAgent('pi', { pluginId })))).toEqual([]);
    expect(loadProxyCapabilities).not.toHaveBeenCalled();
  });
});

describe('useSignedOut', () => {
  const ask = (agents: UserAgentStatus[], failure?: string) => {
    const { wrapper } = createOperationHarness();
    return renderHook((props: { agents: UserAgentStatus[]; failure?: string }) => useSignedOut(props.agents, props.failure), { wrapper, initialProps: { agents, ...(failure ? { failure } : {}) } });
  };
  const checks = () => vi.mocked(probeProxyRuntime).mock.calls.length + vi.mocked(loadProxyCapabilities).mock.calls.length;

  it('is being asked, then says it, and looks again only on coming back while somebody is signed out', async () => {
    const pi = theAgent('pi');
    const { result, unmount } = ask([pi]);
    expect(result.current.of(pi.id)).toBeNull();
    await waitFor(() => expect(result.current.of(pi.id)).toBe(true));
    answers = SIGNED_IN;
    fireEvent.focus(window);
    await waitFor(() => expect(result.current.of(pi.id)).toBe(false));
    const asked = checks();
    fireEvent.focus(window);
    await act(async () => {});
    expect(checks()).toBe(asked);
    unmount();
  });

  it('says nothing about an agent it can’t ask, and asks again when its HOME changes', async () => {
    const kimi = theAgent('pi', { id: 'agent-kimi', pluginId: 'kimi' });
    const { result, rerender } = ask([kimi, theAgent('pi')]);
    expect([result.current.of(kimi.id), result.current.of('nobody')]).toEqual([false, false]);
    await waitFor(() => expect(result.current.of('agent-pi')).toBe(true));
    answers = SIGNED_IN;
    rerender({ agents: [kimi, theAgent('pi', { home: { kind: 'custom', path: '/home/sample/work' } as never })] });
    expect(result.current.of('agent-pi')).toBeNull();
    await waitFor(() => expect(result.current.of('agent-pi')).toBe(false));
  });

  it('another page has the last answer at once, and asks again behind it', async () => {
    const pi = theAgent('pi');
    const first = ask([pi]);
    await waitFor(() => expect(first.result.current.of(pi.id)).toBe(true));
    first.unmount();
    answers = SIGNED_IN;
    const { result } = ask([pi]);
    expect(result.current.of(pi.id)).toBe(true);
    await waitFor(() => expect(result.current.of(pi.id)).toBe(false));
    // It is no answer for another HOME.
    expect(ask([theAgent('pi', { home: { kind: 'custom', path: '/home/sample/work' } as never })]).result.current.of(pi.id)).toBeNull();
  });

  it('the end of a login: the check that began before it is not believed', async () => {
    const pi = theAgent('pi');
    let before!: (list: never) => void;
    vi.mocked(loadProxyCapabilities).mockReturnValueOnce(new Promise(resolve => { before = resolve; }));
    const { result } = ask([pi]);
    await waitFor(() => expect(loadProxyCapabilities).toHaveBeenCalledOnce());
    answers = SIGNED_IN;
    act(() => result.current.again(pi));
    await waitFor(() => expect(result.current.of(pi.id)).toBe(false));
    await act(async () => before(SIGNED_OUT.pi.list as never));
    expect(result.current.of(pi.id)).toBe(false);
  });

  it('stays signed out while the Host is away, and is told so by nobody else', async () => {
    const pi = theAgent('pi');
    const { result, rerender } = ask([pi], 'first');
    await waitFor(() => expect(result.current.of(pi.id)).toBe(true));
    offline();
    fireEvent.focus(window);
    await act(async () => {});
    expect([result.current.of(pi.id), result.current.over(pi.id)]).toEqual([true, false]);
    // What fails now may have another reason.
    rerender({ agents: [pi], failure: 'second' });
    await waitFor(() => expect(result.current.of(pi.id)).toBe(false));
  });

  it('a HOME chosen meanwhile gets an answer of its own', async () => {
    let first!: (list: never) => void;
    vi.mocked(loadProxyCapabilities).mockReturnValueOnce(new Promise(resolve => { first = resolve; }));
    const { result, rerender } = ask([theAgent('pi')]);
    await waitFor(() => expect(loadProxyCapabilities).toHaveBeenCalledOnce());
    answers = SIGNED_IN;
    rerender({ agents: [theAgent('pi', { home: { kind: 'custom', path: '/home/sample/work' } as never })] });
    await waitFor(() => expect(result.current.of('agent-pi')).toBe(false));
    await act(async () => first(SIGNED_OUT.pi.list as never));
    expect(result.current.of('agent-pi')).toBe(false);
  });

  it('and doesn’t keep the old one’s while the Host is away', async () => {
    const { result, rerender } = ask([theAgent('pi')]);
    await waitFor(() => expect(result.current.of('agent-pi')).toBe(true));
    const other = theAgent('pi', { home: { kind: 'custom', path: '/home/sample/work' } as never });
    vi.mocked(loadProxyCapabilities).mockReturnValueOnce(new Promise(() => {}));
    rerender({ agents: [other] });
    offline();
    act(() => result.current.again(other));
    await waitFor(() => expect(result.current.of('agent-pi')).toBe(false));
  });

  it('asks anew for each failure, and knows which one was explained once it is over', async () => {
    const pi = theAgent('pi');
    answers = SIGNED_IN;
    const { result, rerender } = ask([pi], 'first');
    await waitFor(() => expect(result.current.of(pi.id)).toBe(false));
    expect(result.current.over(pi.id)).toBe(false);
    answers = SIGNED_OUT;
    rerender({ agents: [pi], failure: 'second' });
    expect(result.current.of(pi.id)).toBeNull();
    await waitFor(() => expect(result.current.of(pi.id)).toBe(true));
    expect(result.current.over(pi.id)).toBe(false);
    answers = SIGNED_IN;
    fireEvent.focus(window);
    await waitFor(() => expect(result.current.over(pi.id)).toBe(true));
  });
});

describe('a message that was refused', () => {
  it('names the agent nobody is signed in to, else nothing', async () => {
    expect((await refusedSignedOut('agent-zcode', checkCli))?.name).toBe('ZCode');
    expect(await refusedSignedOut('gone', checkCli)).toBeNull();
    answers = SIGNED_IN;
    expect(await refusedSignedOut('agent-zcode', checkCli)).toBeNull();
    vi.mocked(loadAgents).mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await refusedSignedOut('agent-zcode', checkCli)).toBeNull();
  });
  it('waits five seconds for the answer, no longer', async () => {
    vi.useFakeTimers();
    vi.mocked(loadProxyCapabilities).mockReturnValue(new Promise(() => {}));
    let said: unknown = 'waiting';
    void refusedSignedOut('agent-pi', checkCli).then(agent => { said = agent; });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(said).toBe('waiting');
    await vi.advanceTimersByTimeAsync(200);
    expect(said).toBeNull();
  });
  it('one check does for everybody who asks at once', async () => {
    const pi = theAgent('pi');
    expect(await Promise.all([checkSignedOut(pi, checkCli), checkSignedOut(pi, checkCli)])).toEqual([true, true]);
    expect(loadProxyCapabilities).toHaveBeenCalledOnce();
  });
  it('a session that could not be made is remembered with its agent, where that can be told', () => {
    rememberAskedFor('run-1', 'agent-minimax', 'io.minimax.code');
    rememberAskedFor('run-2', 'agent-claude', 'claude');
    expect([agentAskedFor('run-1'), agentAskedFor('run-2'), agentAskedFor(undefined)]).toEqual(['agent-minimax', undefined, undefined]);
  });
});

describe('useBeganSignedOut', () => {
  const began = async (name: AgentName, own: Recorded['list']['configOptions'] | undefined, ask = true) => {
    const { result, unmount } = renderHook(() => useBeganSignedOut({ turn_config_options: own } as never, theAgent(name), ask));
    await act(async () => {});
    const said = result.current;
    unmount();
    return said;
  };
  it('a session without a model, whose agent has one now', async () => {
    answers = SIGNED_IN;
    expect([await began('pi', SIGNED_OUT.pi.list.configOptions), await began('zcode', SIGNED_OUT.zcode.list.configOptions)]).toEqual([true, true]);
  });
  it('not one that has a model, that says nothing of its options, or that is not asked about', async () => {
    answers = SIGNED_IN;
    expect(await began('pi', SIGNED_IN.pi.list.configOptions)).toBe(false);
    expect(await began('pi', undefined)).toBe(false);
    expect(await began('pi', SIGNED_OUT.pi.list.configOptions, false)).toBe(false);
  });
  it('not while the agent has none either, and not MiniMax Code, which makes no session signed out', async () => {
    expect(await began('zcode', SIGNED_OUT.zcode.list.configOptions)).toBe(false);
    answers = SIGNED_IN;
    expect(await began('minimax', [])).toBe(false);
  });
});
