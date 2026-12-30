// The page of a new session whose agent nobody is signed in to (v0.8.6).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { __resetSignedOutForTests, agentAskedFor } from '../src/agents/signed-out.js';
import { loadAgentDraftDefaults, loadAgents, probeProxyRuntime } from '../src/api.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { OperationRun } from '../src/operations/types.js';
import { CodingView, type CodingViewProps } from '../src/views/CodingView.js';
import { REFUSED, SIGNED_IN, SIGNED_OUT, defaultsOf, theAgent } from './fixtures/signed-out-answers.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { createOperationHarness } from './operation-test-utils.js';

vi.mock('../src/api.js', () => ({
  peekAgents: vi.fn(() => null), loadAgents: vi.fn(), loadAgentDraftDefaults: vi.fn(), probeProxyRuntime: vi.fn(),
  loadProxyModels: vi.fn(async () => []), loadSettings: vi.fn(async () => null),
  loadProxyCapabilities: vi.fn(async () => ({ protocolVersion: 'test', models: [], modes: [], slashCommands: [], configOptions: [] })),
  loadResolvedProxyCatalog: vi.fn(async () => ({ catalogRevision: 'r', input: [{ type: 'text' }], configOptions: [], slashCommands: [], resolvedDefaults: { sessionConfig: {}, turnConfig: {} } })),
}));

const workspaces = [{ id: 'ws-1', name: 'Alpha', path: '/tmp/alpha' }, { id: 'ws-2', name: 'Beta', path: '/tmp/beta' }] as Workspace[];
const kimi = { ...theAgent('pi'), id: 'agent-kimi', pluginId: 'kimi', proxy: 'kimi', name: 'Kimi Code' } as UserAgentStatus;
const run = (phase: OperationRun['phase']): OperationRun => ({ id: 'create-1', name: 'session.create', entityKey: 'session:new', phase, startedAt: 1, ...(phase === 'failed' ? { error: REFUSED.minimax.message } : {}) } as OperationRun);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetSignedOutForTests();
  clearComposerCapabilityCaches();
  vi.mocked(loadAgents).mockResolvedValue([theAgent('minimax')]);
  vi.mocked(loadAgentDraftDefaults).mockImplementation(async pluginId => defaultsOf(pluginId) as never);
  vi.mocked(probeProxyRuntime).mockResolvedValue(SIGNED_OUT.minimax.check as never);
});

function open(overrides: Partial<CodingViewProps> = {}) {
  const { wrapper } = createOperationHarness();
  const props: CodingViewProps = {
    workspaces, onNewWorkspace: vi.fn(), onCreateSession: vi.fn(() => run('pending')), creatingSession: false, onClearSessionCreateRun: vi.fn(),
    onVerifySessionCreate: vi.fn(async () => {}), onOpenSignIn: vi.fn(), ...overrides,
  };
  const element = (more: Partial<CodingViewProps> = {}) => <LocaleProvider locale="en"><CodingView {...props} {...more} /></LocaleProvider>;
  const view = render(element(), { wrapper });
  return { props, show: (more: Partial<CodingViewProps>) => view.rerender(element(more)) };
}
async function send(text: string, onCreate: CodingViewProps['onCreateSession']) {
  await screen.findByTestId('ns-agent-picker');
  await act(async () => {});
  typeInlineComposer(screen.getByTestId('ns-message-input'), text);
  await waitFor(() => expect(screen.getByTestId('ns-send')).toBeEnabled());
  fireEvent.click(screen.getByTestId('ns-send'));
  await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
}
const raw = () => screen.queryByTestId('session-create-error');

it('says it in place of the raw words, keeps the message, and goes after the sign-in', async () => {
  const { props, show } = open();
  await send('Hello there', props.onCreateSession);
  expect(agentAskedFor('create-1')).toBe('agent-minimax');
  show({ sessionCreateRun: run('failed') });
  const box = await screen.findByTestId('signed-out-notice');
  expect(box).toHaveTextContent('Nobody is signed in to MiniMax Code.Sign in, then try again.');
  expect(raw()).toBeNull();
  expect(document.body).not.toHaveTextContent('RUNTIME_AUTH_REQUIRED');
  expect(screen.getByTestId('ns-message-input')).toHaveTextContent('Hello there');
  fireEvent.click(within(box).getByRole('button', { name: 'Go to sign-in' }));
  expect(vi.mocked(props.onOpenSignIn!).mock.calls).toEqual([['agent-minimax']]);
  fireEvent.click(within(box).getByRole('button', { name: 'Show details' }));
  expect(screen.getByTestId('signed-out-details')).toHaveTextContent(REFUSED.minimax.message);

  vi.mocked(probeProxyRuntime).mockResolvedValue(SIGNED_IN.minimax.check as never);
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByTestId('signed-out-notice')).toBeNull());
  expect(raw()).toBeNull();
  expect(screen.getByTestId('ns-message-input')).toHaveTextContent('Hello there');
  expect(screen.getByTestId('ns-send')).toBeEnabled();
});

it('shows the raw words where it is not known, and for another agent', async () => {
  vi.mocked(probeProxyRuntime).mockResolvedValue({ readinessIssue: { code: 'RUNTIME_CHECK_FAILED', message: '', repairable: true } } as never);
  const { props, show } = open();
  await send('Hello there', props.onCreateSession);
  show({ sessionCreateRun: run('failed') });
  await waitFor(() => expect(probeProxyRuntime).toHaveBeenCalled());
  await act(async () => {});
  expect(raw()).toHaveTextContent(REFUSED.minimax.message);
  expect(screen.queryByTestId('signed-out-notice')).toBeNull();
});

it('another agent’s failure is untouched', async () => {
  vi.mocked(loadAgents).mockResolvedValue([kimi]);
  const { props, show } = open();
  await send('Hello there', props.onCreateSession);
  show({ sessionCreateRun: run('failed') });
  await act(async () => {});
  expect(raw()).toHaveTextContent(REFUSED.minimax.message);
  expect(probeProxyRuntime).not.toHaveBeenCalled();
});

it('opens with the message, the project and the agent of the session it comes from', async () => {
  vi.mocked(loadAgents).mockResolvedValue([kimi, theAgent('pi')]);
  const onConsume = vi.fn();
  const { props, show } = open();
  await waitFor(() => expect(screen.getByTestId('ns-agent-picker')).toHaveTextContent('Select agent'));
  expect(screen.getByTestId('ns-workspace-chip')).toHaveTextContent('Alpha');
  show({ openNewForWorkspace: 'ws-2', openNewWithMessage: 'Tidy the importer', openNewWithAgent: 'agent-pi', onConsumeOpenNewWithMessage: onConsume });
  await waitFor(() => expect(screen.getByTestId('ns-agent-picker')).toHaveTextContent('Pi'));
  expect(screen.getByTestId('ns-message-input')).toHaveTextContent('Tidy the importer');
  expect(screen.getByTestId('ns-workspace-chip')).toHaveTextContent('Beta');
  expect(onConsume).toHaveBeenCalled();
  await waitFor(() => expect(screen.getByTestId('ns-send')).toBeEnabled());
  fireEvent.click(screen.getByTestId('ns-send'));
  await waitFor(() => expect(props.onCreateSession).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-2', agentId: 'agent-pi', firstMessage: 'Tidy the importer' })));
});
