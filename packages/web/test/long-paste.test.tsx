// v0.8.6: a long paste in the three message boxes: a session's, a new
// session's and the one of a conversation with a bot. Each case runs the real
// box, with the exact edges of "long".
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PASTED_TEXT_BYTES, type Session, type UserAgentStatus, type Workspace } from '@gian/shared';
import { Composer } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { clearScopeMemory, scopeKey, useScopeComposer } from '../src/conversations/scope-memory.js';
import { ImComposer } from '../src/im-composer/ImComposer.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { NewSessionView } from '../src/views/new-session-view.js';

const { agents } = vi.hoisted(() => ({ agents: vi.fn() }));
vi.mock('../src/desktop-bridge.js', () => ({ desktopBridge: () => ({ resources: { pick: vi.fn() } }) }));
vi.mock('../src/api.js', async original => ({
  ...await original<typeof import('../src/api.js')>(),
  loadAgents: agents, peekAgents: () => null, loadSettings: vi.fn(async () => ({})),
  loadProxyModels: vi.fn(async () => []), loadProxyCapabilities: vi.fn(async () => ({ models: [], modes: [], slashCommands: [] })),
  loadResolvedProxyCatalog: vi.fn(async () => ({ configOptions: [], input: [], slashCommands: [], resolvedDefaults: { sessionConfig: {}, turnConfig: {} } })),
  loadSlashCommands: vi.fn(async () => []), loadSessionSlashCommands: vi.fn(async () => []), loadNativeConfig: vi.fn(async () => null),
  imRequest: vi.fn(async () => ({})),
}));

interface Box {
  input: HTMLElement;
  /** Something goes wrong, and the box says so. */
  fail: () => Promise<void>;
  error: () => Element | null;
  /** Its long pastes: a chip in the words, or a card that opens. */
  cards: () => number;
  files: () => number;
}

const pickFails = async () => {
  // No operations here, so the desktop's file dialog can't open.
  await userEvent.click(screen.getByRole('button', { name: 'Add files and more' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Files and folders' }));
};
const chips = (kind: string) => document.querySelectorAll(`.composer-inline-reference[data-reference-type="${kind}"]`).length;

const SESSION = {
  id: 'one', name: 'one', type: 'coding', workspace_id: 'ws', executor: 'codex', model: null, approval_mode: 'ask', thinking_effort: null,
  status: 'done', archived: 0, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [],
  created_at: '2026-07-29T00:00:00.000Z', updated_at: '2026-07-29T00:00:00.000Z',
} as unknown as Session;
async function openSession(): Promise<Box> {
  render(
    <LocaleProvider locale="en">
      <Composer session={SESSION} executor="codex" workspaceId="ws" disabled={false} running={false} onSend={vi.fn()} onSendSkill={vi.fn()} onStop={vi.fn()} onQueueAdd={vi.fn()}
                onSetMode={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} />
    </LocaleProvider>,
  );
  return {
    input: screen.getByRole('textbox'), fail: pickFails, error: () => document.querySelector('.composer-error'),
    cards: () => chips('context'), files: () => chips('attachment'),
  };
}

const WORKSPACE = { id: 'ws', name: 'Alpha', path: '/tmp/ws', sort_order: 0, hidden: 0, pinned: 0, created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z' } as Workspace;
const AGENT = {
  id: 'codex-1', name: 'Codex', pluginId: 'codex', proxy: 'codex', cliPath: '/bin/codex', defaults: { model: '', thinking: '', mode: '' }, proxyName: 'Codex', ready: true,
  cli: { state: 'ready', path: '/bin/codex', version: '1.0.0', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/codex', version: '0.1.0', source: 'github-release', defaults: { model: '', thinking: '', mode: '' } },
  runtimeProfile: null, officialInstallUrl: 'https://example.invalid',
} as unknown as UserAgentStatus;
async function openNewSession(): Promise<Box> {
  render(
    <LocaleProvider locale="en">
      <NewSessionView workspaces={[WORKSPACE]} initialAgentId="codex-1" onNewWorkspace={vi.fn()} onCreate={vi.fn()} onCancel={vi.fn()} creating={false} />
    </LocaleProvider>,
  );
  await screen.findByTestId('ns-agent-picker');
  return {
    input: screen.getByTestId('ns-message-input'), fail: pickFails, error: () => screen.queryByTestId('new-session-attachment-error'),
    cards: () => chips('context'), files: () => chips('attachment'),
  };
}

function Room() {
  const composer = useScopeComposer(scopeKey('one', null), async () => undefined);
  return <ImComposer rich composer={composer} upload={async file => ({ path: `/store/${file.name}`, name: file.name, mime: file.type, size: file.size })} placeholder="Message" testId="room" retryTestId="retry" failedLabel="Not sent" sendLabel="Send" retryLabel="Retry" />;
}
async function openConversation(): Promise<Box> {
  render(<LocaleProvider locale="en"><Room /></LocaleProvider>);
  const input = screen.getByTestId('room-input');
  const pastes = () => document.querySelectorAll('.imc-paste').length;
  return {
    input,
    fail: async () => {
      const big = new File(['x'], 'big.zip', { type: 'application/zip' });
      Object.defineProperty(big, 'size', { value: 30 * 1024 * 1024 });
      fireEvent.paste(input, { clipboardData: { types: ['Files'], getData: () => '', items: [{ kind: 'file', type: big.type, getAsFile: () => big }] } });
    },
    error: () => document.querySelector('.composer-note'),
    // A paste for the store is a card here, too: nobody sees a file.
    cards: pastes, files: pastes,
  };
}

/** What is in the box beside its chips, without the breaks between lines. */
const words = (input: HTMLElement) => {
  const copy = input.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.composer-inline-reference').forEach(chip => chip.remove());
  return (copy.textContent ?? '').trim();
};
const paste = (input: HTMLElement, text: string) => act(async () => {
  input.focus();
  fireEvent.paste(input, { clipboardData: { types: ['text/plain'], files: [], items: [], getData: (type: string) => (type === 'text/plain' ? text : '') } });
});
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');
const letters = (count: number) => 'x'.repeat(count);

beforeEach(() => {
  localStorage.clear(); clearScopeMemory(); clearComposerCapabilityCaches();
  agents.mockResolvedValue([AGENT]);
  Object.defineProperties(URL, { createObjectURL: { configurable: true, value: () => 'blob:paste' }, revokeObjectURL: { configurable: true, value: () => undefined } });
});

describe.each([
  ['a session', openSession],
  ['a new session', openNewSession],
  ['a conversation', openConversation],
] as const)('a long paste in %s', (_, open) => {
  it.each([
    ['7 lines', lines(7), 'text'], ['8 lines', lines(8), 'text'], ['9 lines', lines(9), 'card'],
    ['799 characters', letters(799), 'text'], ['800 characters', letters(800), 'text'], ['801 characters', letters(801), 'card'],
  ])('%s', async (_name, text, becomes) => {
    const box = await open();
    await paste(box.input, text);
    expect(box.cards()).toBe(becomes === 'card' ? 1 : 0);
    expect(words(box.input)).toBe(becomes === 'card' ? '' : text.replaceAll('\n', ''));
  });
});

const says = (box: Box) => (box.error() ? 'there' : 'gone');

it.each([
  ['a session', openSession],
  ['a new session', openNewSession],
  ['a conversation', openConversation],
] as const)('a long paste takes the old error away in %s', async (_, open) => {
  const box = await open();
  await box.fail();
  expect(says(box)).toBe('there');
  await paste(box.input, 'a word');
  expect(says(box)).toBe('there');
  await paste(box.input, lines(9));
  expect([box.cards(), says(box)]).toEqual([1, 'gone']);

  await box.fail();
  const before = box.files();
  await paste(box.input, letters(MAX_PASTED_TEXT_BYTES + 1));
  expect([box.files(), says(box)]).toEqual([before + 1, 'gone']);
});

it.each([
  ['a session', openSession],
  ['a new session', openNewSession],
] as const)('taking a chip out takes the old error away in %s', async (_, open) => {
  const box = await open();
  await paste(box.input, lines(9));
  await box.fail();
  await userEvent.click(document.querySelector('.composer-inline-reference')!);
  await userEvent.click(await screen.findByRole('button', { name: 'Remove context' }));
  expect(box.cards()).toBe(0);
  expect(says(box)).toBe('gone');
});
