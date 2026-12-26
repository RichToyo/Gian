// The New Session view starts a session with what is on screen: Enter right
// after an edit, before React has rendered it, still takes the newest draft.
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { loadAgents } from '../src/api.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { createOperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import { OperationDispatcherProvider, OperationStoreProvider } from '../src/operations/use-operations.js';
import { NewSessionView, newSessionDraftStorageKey } from '../src/views/new-session-view.js';
import { press, typeAndThen, typeInlineComposer } from './inline-composer-test-utils.js';

vi.mock('../src/desktop-bridge.js', () => ({ desktopBridge: () => undefined }));
vi.mock('../src/api.js', () => ({
  loadAgents: vi.fn(),
  peekAgents: vi.fn(() => null),
  loadProxyModels: vi.fn(async () => []),
  loadProxyCapabilities: vi.fn(async () => ({ protocolVersion: 'test', models: [], modes: [], slashCommands: [] })),
  loadResolvedProxyCatalog: vi.fn(async () => ({
    catalogRevision: 'resolved', input: [{ type: 'text' }], configOptions: [], slashCommands: [],
    resolvedDefaults: { sessionConfig: {}, turnConfig: {} },
  })),
  loadSettings: vi.fn(async () => null),
}));

const agent = {
  id: 'agent-codex-1', name: 'Codex', pluginId: 'codex', proxy: 'codex', cliPath: '/bin/codex', proxyName: 'Codex', ready: true,
  defaults: { model: '', thinking: '', mode: '' }, runtimeProfile: null, officialInstallUrl: 'https://example.invalid',
  cli: { state: 'ready', path: '/bin/codex', version: '1.0.0', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/codex', version: '0.1.0', source: 'github-release', defaults: { model: '', thinking: '', mode: '' } },
} as unknown as UserAgentStatus;
const workspace = (id: string, name: string): Workspace => ({
  id, name, path: `/tmp/${id}`, sort_order: 0, hidden: 0, pinned: 0, created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z',
});
const element = (props: Partial<React.ComponentProps<typeof NewSessionView>>) => {
  const store = createOperationStore();
  return (
    <LocaleProvider locale="en">
      <OperationStoreProvider store={store}>
        <OperationDispatcherProvider dispatcher={createOperationDispatcher({ store })}>
          <NewSessionView workspaces={[workspace('ws-1', 'Alpha'), workspace('ws-2', 'Beta')]} onNewWorkspace={() => {}} onCreate={() => {}}
                          onCancel={() => {}} creating={false} {...props} />
        </OperationDispatcherProvider>
      </OperationStoreProvider>
    </LocaleProvider>
  );
};
async function open(props: Partial<React.ComponentProps<typeof NewSessionView>> = {}) {
  const onCreate = vi.fn();
  const view = render(element({ onCreate, ...props }));
  // Ready to send: the one agent is chosen and its catalog has loaded.
  await screen.findByTestId('ns-agent-picker');
  const box = screen.getByTestId('ns-message-input');
  await act(async () => {});
  return { onCreate, box, ...view };
}
const stored = (id = 'ws-1') => JSON.parse(localStorage.getItem(newSessionDraftStorageKey({ kind: 'workspace', id })) ?? 'null') as
  { message: string; contextItems?: unknown[] } | null;
const manyLines = Array.from({ length: 10 }, (_, index) => `line ${index}`).join('\n');
function paste(box: HTMLElement, text: string): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { items: [], files: [], types: ['text/plain'], getData: (type: string) => (type === 'text/plain' ? text : '') } });
  box.dispatchEvent(event);
}

beforeEach(() => {
  localStorage.clear();
  clearComposerCapabilityCaches();
  vi.mocked(loadAgents).mockResolvedValue([agent]);
});

describe.each([['rendered late', true], ['not even committed by the editor', false]])('the last letter, %s', (_name, committed) => {
  it('is in the first message with Enter', async () => {
    const { onCreate, box } = await open();
    typeInlineComposer(box, 'Include the earlier resul');
    typeAndThen(box, 't', () => press(box, 'Enter'), { committed });
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onCreate.mock.calls.map(([input]) => input.firstMessage)).toEqual(['Include the earlier result']);
  });

  it('is in the first message with the Send button', async () => {
    const { onCreate, box } = await open();
    typeInlineComposer(box, 'Include the earlier resul');
    typeAndThen(box, 't', () => screen.getByTestId('ns-send').click(), { committed });
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onCreate.mock.calls.map(([input]) => input.firstMessage)).toEqual(['Include the earlier result']);
  });

  it('is enough for a message of one letter', async () => {
    const { onCreate, box } = await open();
    typeAndThen(box, 'y', () => press(box, 'Enter'), { committed });
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ firstMessage: 'y' })));
  });
});

it('starts one session when Enter comes twice', async () => {
  const { onCreate, box } = await open();
  typeAndThen(box, 'one session', () => { press(box, 'Enter'); press(box, 'Enter'); });
  await waitFor(() => expect(onCreate).toHaveBeenCalled());
  await act(async () => {});
  expect(onCreate).toHaveBeenCalledTimes(1);
});

it('takes a card pasted right before Enter along', async () => {
  const { onCreate, box } = await open();
  typeInlineComposer(box, 'Read this ');
  act(() => { paste(box, manyLines); press(box, 'Enter'); });
  await waitFor(() => expect(onCreate).toHaveBeenCalled());
  const [input] = onCreate.mock.calls[0]!;
  expect(input.contextItems).toEqual([expect.objectContaining({ type: 'pastedText', text: manyLines })]);
  expect(input.composerDocument.segments).toContainEqual(expect.objectContaining({ type: 'reference', id: input.contextItems[0].id }));
});

it('keeps the whole draft when the session could not be created', async () => {
  const { onCreate, box, rerender } = await open();
  typeAndThen(box, 'keep this', () => press(box, 'Enter'));
  await waitFor(() => expect(onCreate).toHaveBeenCalled());
  rerender(element({ onCreate, createError: 'The session could not be created.' }));
  expect(await screen.findByTestId('session-create-error')).toBeInTheDocument();
  expect(screen.getByTestId('ns-message-input')).toHaveTextContent('keep this');
  expect(stored()?.message).toBe('keep this');
});

it('stores the last letter when the view goes away with it', async () => {
  const { box, unmount } = await open();
  typeInlineComposer(box, 'not sent ye');
  typeAndThen(box, 't', unmount);
  expect(stored()?.message).toBe('not sent yet');
});

it('keeps the last letter with its workspace when another one is chosen', async () => {
  const { box } = await open();
  typeInlineComposer(box, 'for Alph');
  await userEvent.click(screen.getByTestId('ns-workspace-chip'));
  const beta = await screen.findByTestId('ns-workspace-option-ws-2');
  typeAndThen(box, 'a', () => beta.click());
  await act(async () => {});
  expect(stored('ws-1')?.message).toBe('for Alpha');
  expect(box).toHaveTextContent('');
});
