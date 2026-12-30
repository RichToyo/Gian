// The note for a message or a session the Host refused (v0.8.6): with nobody
// signed in to its agent the page says so itself, so no raw words on top.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ServerToClientMessage, Session } from '@gian/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __resetSignedOutForTests, rememberAskedFor, useSignedOut } from '../src/agents/signed-out.js';
import { loadAgentDraftDefaults, loadAgents, loadProxyCapabilities, probeProxyRuntime } from '../src/api.js';
import { useAppSocket } from '../src/controllers/use-app-socket.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { TabInFrontContext } from '../src/workbench/dirty-tabs.js';
import type { GianWs, WsListener, WsStateListener } from '../src/ws.js';
import { REFUSED, SIGNED_IN, SIGNED_OUT, defaultsOf, theAgent, type AgentName, type Recorded } from './fixtures/signed-out-answers.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { createOperationHarness } from './operation-test-utils.js';
import '../src/operations/message.js';

vi.mock('../src/api.js', () => ({
  loadSessions: vi.fn(async () => []), loadWorkspaces: vi.fn(async () => []),
  loadInboxPage: vi.fn(async () => ({ items: [], next_cursor: null, pending_count: 0, inbox_revision: 0 })),
  loadAgents: vi.fn(), loadProxyCapabilities: vi.fn(), loadAgentDraftDefaults: vi.fn(), probeProxyRuntime: vi.fn(),
}));

let answers: Record<AgentName, Recorded>;
const NAMES: AgentName[] = ['zcode', 'pi', 'minimax'];
beforeEach(() => {
  vi.clearAllMocks();
  __resetFeedback();
  __resetSignedOutForTests();
  answers = SIGNED_OUT;
  vi.mocked(loadAgents).mockImplementation(async () => NAMES.map(name => theAgent(name)));
  vi.mocked(loadAgentDraftDefaults).mockImplementation(async pluginId => defaultsOf(pluginId) as never);
  vi.mocked(loadProxyCapabilities).mockImplementation(async (_, id) => answers[id!.replace('agent-', '') as AgentName].list as never);
  vi.mocked(probeProxyRuntime).mockImplementation(async pluginId => answers[NAMES.find(name => theAgent(name).pluginId === pluginId)!].check as never);
});
afterEach(() => { cleanup(); __resetFeedback(); });

/** The page that shows what became of a request. */
function pageOf(failure: string, name: AgentName, inFront = true) {
  const { wrapper: Operations } = createOperationHarness();
  renderHook(() => useSignedOut([theAgent(name)], failure), {
    wrapper: ({ children }) => <TabInFrontContext.Provider value={inFront}><Operations>{children}</Operations></TabInFrontContext.Provider>,
  });
}

function connect() {
  const listeners = new Set<WsListener>();
  const ws = {
    connect: vi.fn(), disconnect: vi.fn(), send: vi.fn(),
    onMessage: (listener: WsListener) => { listeners.add(listener); return () => listeners.delete(listener); },
    onState: (listener: WsStateListener) => { listener('closed', 0); return () => {}; },
  } as unknown as GianWs;
  const sessions = [
    sessionContractFixture({ id: 's-zcode', executor: 'com.zhipu.zcode' as never, agent_id: 'agent-zcode' }),
    sessionContractFixture({ id: 's-kimi', executor: 'kimi' as never, agent_id: 'agent-kimi' }),
  ] as Session[];
  const { store, dispatcher, transport } = createOperationHarness();
  const set = vi.fn();
  renderHook(() => useAppSocket({
    authStatus: 'authenticated', ws, sessionsRef: { current: sessions }, itemsBySessionRef: { current: {} }, activeSessionIdRef: { current: null },
    pendingFirstMessageRef: { current: null }, setWsState: set, setWsAttempt: set, setAuthed: set, setWorkspaces: set, refreshWorkingTrees: vi.fn(), setSessions: set,
    setSideChats: set, sideChatsRef: { current: [] }, setItemsBySidechat: set, setPendingBySidechat: set, setSystemConfig: set, setRunner: set, setActiveSessionId: set,
    setItemsBySession: set, setPendingBySession: set, setQueueBySession: set, setPlanStateBySession: set, markSessionHistoryLive: vi.fn(),
    operationStore: store, ops: dispatcher,
  } as never));
  /** The Host refuses the last request, in the order and with the names it has on the wire. */
  const refuse = (refusal = REFUSED.zcode) => act(async () => {
    const sent = transport.sent.at(-1) as unknown as { type: string; request_id: string; session_id?: string };
    const of = { request_type: sent.type, request_id: sent.request_id, ...(sent.session_id ? { session_id: sent.session_id } : {}) };
    for (const listener of listeners) listener({ type: 'error', ...refusal, ...of } as unknown as ServerToClientMessage);
    transport.emit({ type: 'operation:result', ...of, ok: false, error: refusal } as unknown as ServerToClientMessage);
  });
  return {
    refuse,
    send: (sessionId = 's-zcode') => dispatcher.dispatch('message.send', { sessionId, text: 'Hello', exec: 'zcode', sendId: 'send-1' } as never).id,
    create: () => dispatcher.dispatch('session.create', { workspaceId: 'ws-1', agentId: 'agent-minimax', executor: 'io.minimax.code' } as never).id,
    rename: () => dispatcher.dispatch('session.rename', { sessionId: 's-zcode', name: 'Other' } as never).id,
  };
}
const toasts = () => getSnapshot().toasts.map(({ title, message }) => [title, message]);
const settled = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); };
const RAW = [[REFUSED.zcode.code, REFUSED.zcode.message]];
const said = (name: string) => [[`Nobody is signed in to ${name}.`, 'Sign in, then try again.']];

it('says it in words, and nothing where the conversation in front says so itself', async () => {
  const { send, refuse } = connect();
  send();
  await refuse();
  await waitFor(() => expect(toasts()).toEqual(said('ZCode')));
  __resetFeedback();
  pageOf(send(), 'zcode', false);
  await refuse();
  await waitFor(() => expect(toasts()).toEqual(said('ZCode')));
  __resetFeedback();
  pageOf(send(), 'zcode');
  await refuse();
  await settled();
  expect(toasts()).toEqual([]);
});

it('a session that could not be made: its page says it, or this where somebody has left it', async () => {
  const { create, refuse } = connect();
  rememberAskedFor(create(), 'agent-minimax', 'io.minimax.code');
  await refuse(REFUSED.minimax);
  await waitFor(() => expect(toasts()).toEqual(said('MiniMax Code')));
  __resetFeedback();
  const run = create();
  rememberAskedFor(run, 'agent-minimax', 'io.minimax.code');
  pageOf(run, 'minimax');
  await refuse(REFUSED.minimax);
  await settled();
  expect(toasts()).toEqual([]);
  create(); // by something else than that page
  await refuse(REFUSED.minimax);
  expect(toasts()).toEqual([[REFUSED.minimax.code, REFUSED.minimax.message]]);
});

it('signed in, or not known: the words of the failure, as before', async () => {
  answers = SIGNED_IN;
  const { send, refuse } = connect();
  pageOf(send(), 'zcode');
  await refuse();
  await waitFor(() => expect(toasts()).toEqual(RAW));
  __resetFeedback();
  vi.mocked(loadAgents).mockRejectedValue(new TypeError('Failed to fetch'));
  send();
  await refuse();
  await waitFor(() => expect(toasts()).toEqual(RAW));
});

it('another agent, or another request: at once, and nobody is asked', async () => {
  const { send, rename, refuse } = connect();
  send('s-kimi');
  await refuse();
  expect(toasts()).toEqual(RAW);
  __resetFeedback();
  rename();
  await refuse();
  expect(toasts()).toEqual(RAW);
  expect(loadAgents).not.toHaveBeenCalled();
});
