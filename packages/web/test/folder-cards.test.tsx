// A folder that is dropped or pasted is a folder before it is sent (v0.8.5), in
// IM's box, a session's and New Session's: the desktop says what each thing is.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UNDO_COMMAND, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerDocument, Session, UserAgentStatus, Workspace } from '@gian/shared';
import { loadAgents, uploadAttachment } from '../src/api.js';
import { Composer } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { clearScopeMemory, scopeKey, useScopeComposer } from '../src/conversations/scope-memory.js';
import type { ImParts } from '../src/im-composer/model.js';
import { ImComposer } from '../src/im-composer/ImComposer.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { createOperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import { OperationDispatcherProvider, OperationStoreProvider } from '../src/operations/use-operations.js';
import { NewSessionView } from '../src/views/new-session-view.js';
import { typeInlineComposer, typeKeys } from './inline-composer-test-utils.js';

vi.mock('../src/api.js', () => ({
  loadAgents: vi.fn(), peekAgents: vi.fn(() => null), loadSettings: vi.fn(async () => null), loadNativeConfig: vi.fn(async () => null),
  loadProxyModels: vi.fn(async () => []), loadProxyCapabilities: vi.fn(async () => ({ protocolVersion: 'test', models: [], modes: [], slashCommands: [] })),
  loadResolvedProxyCatalog: vi.fn(async () => ({ catalogRevision: 'resolved', input: [{ type: 'text' }, { type: 'localImage' }, { type: 'localFile' }], configOptions: [], slashCommands: [], resolvedDefaults: { sessionConfig: {}, turnConfig: {} } })),
  loadSlashCommands: vi.fn(async () => []), loadSessionSlashCommands: vi.fn(async () => []), uploadAttachment: vi.fn(), dropSession: vi.fn(), mergeSession: vi.fn(),
}));

type Kind = 'file' | 'folder' | 'none' | null;
const HOME = '/Users/me';
/** The desktop app: `disk` is what is there, by name; `answer` lets a held answer go. */
function desktop(disk: Record<string, Kind>, { hold = false, old = false, fails = false } = {}) {
  let go = () => {};
  const held = hold ? new Promise<void>(done => { go = done; }) : Promise.resolve();
  const kinds = vi.fn(async (files: File[]) => { await held; if (fails) throw new Error('not today'); return files.map(file => disk[file.name] ?? null); });
  (window as { gianDesktop?: unknown }).gianDesktop = { files: { pathForFile: (file: File) => (file.name === 'image.png' ? '' : `${HOME}/${file.name}`), ...(old ? {} : { kinds }) } };
  return { kinds, answer: () => act(async () => { go(); await held; }) };
}
const thing = (name: string, type = '') => new File(['x'], name, { type });
const transfer = (files: File[], text = '', folders: string[] = []) => ({
  types: ['Files'], files, getData: (type: string) => (type === 'text/plain' ? text : ''),
  items: files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: folders.includes(file.name) }) })),
});
const byDrop = (box: HTMLElement, files: File[], folders?: string[]) => fireEvent.drop(box.closest('form')!, { dataTransfer: transfer(files, '', folders) });
const byPaste = (box: HTMLElement, files: File[], text = files.map(file => file.name).join('\n')) => fireEvent.paste(box, { clipboardData: transfer(files, text) });

/** Each card under the words, as it reads: "assets · Folder · /Users/me/Desktop"; "…" while it waits. */
const cards = (box: HTMLElement) => [...box.closest('form')!.querySelectorAll('.imc-card, .imc-tile')].map(card => [
  card.querySelector('.imc-card-name')?.textContent ?? 'picture', card.querySelector('.imc-card-meta')?.textContent, card.querySelector('.ui-spin, [class*="spin"]') ? '…' : null].filter(Boolean).join(' · '));

const agent = {
  id: 'agent-codex-1', name: 'Codex', pluginId: 'codex', proxy: 'codex', cliPath: '/bin/codex', proxyName: 'Codex', ready: true, defaults: { model: '', thinking: '', mode: '' }, runtimeProfile: null, officialInstallUrl: 'https://example.invalid',
  cli: { state: 'ready', path: '/bin/codex', version: '1.0.0', source: 'path' }, plugin: { state: 'ready', path: '/proxy/codex', version: '0.1.0', source: 'github-release', defaults: { model: '', thinking: '', mode: '' } },
} as unknown as UserAgentStatus;
const workspace = { id: 'ws-1', name: 'Alpha', path: '/tmp/ws-1', sort_order: 0, hidden: 0, pinned: 0, created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z' } as Workspace;
const session = {
  id: 'session-a', name: 'a', type: 'coding', workspace_id: 'ws-1', executor: 'claude', model: null, approval_mode: 'ask', thinking_effort: null, active_channel: 'web', status: 'idle', archived: 0, worktree_path: null, branch: null,
  base_branch: null, worktree_outcome: null, native_session_id: null, service_tier: null, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [], created_at: '2026-07-30T00:00:00.000Z', updated_at: '2026-07-30T00:00:00.000Z',
} as unknown as Session;

const within1 = (node: React.ReactNode) => {
  const store = createOperationStore();
  return render(<LocaleProvider locale="en"><OperationStoreProvider store={store}><OperationDispatcherProvider dispatcher={createOperationDispatcher({ store })}>{node}</OperationDispatcherProvider></OperationStoreProvider></LocaleProvider>);
};
/** What went out: the folders and files by path or name, the words, and what each chip in them says it is. */
interface Sent { folders: string[]; files: string[]; words: string; chips?: string[] }
interface Box { box: HTMLElement; sent: () => Sent[]; send: () => HTMLElement }
const paths = (items: ReadonlyArray<{ type: string; path?: string }> = [], type = 'folder') => items.flatMap(item => (item.type === type && item.path ? [item.path] : []));

const chips = (document?: ComposerDocument) => document?.segments.flatMap(part => (part.type === 'reference' ? [`${part.label}: ${part.referenceType}`] : []));
const undo = (box: HTMLElement) => act(async () => { (box as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!.dispatchCommand(UNDO_COMMAND, undefined); });

const BOXES: Array<[string, () => Promise<Box>]> = [
  ['IM', async () => {
    const out: Sent[] = [];
    function Room() {
      const composer = useScopeComposer(scopeKey('build', null), async ({ text, parts }: { text: string; parts: ImParts }) => {
        out.push({ words: text, folders: paths(parts.paths), files: [...paths(parts.paths, 'file'), ...parts.uploads.map(item => item.path!)] });
      });
      return <ImComposer composer={composer} upload={async file => ({ path: `/store/${file.name}`, name: file.name, mime: file.type, size: file.size })} placeholder="Message" testId="main" retryTestId="retry" failedLabel="" sendLabel="Send" retryLabel="" />;
    }
    within1(<Room />);
    return { box: screen.getByTestId('main-input'), sent: () => out, send: () => within(screen.getByTestId('main')).getByRole('button', { name: /^(Send|Uploading…)$/ }) };
  }],
  ['a session', async () => {
    const onSend = vi.fn();
    vi.mocked(uploadAttachment).mockImplementation(async (_id, blob, name) => ({ path: `/store/${name}`, name: name!, size: blob.size, mime: blob.type }));
    const off = vi.fn();
    within1(<Composer session={session} executor="claude" workspaceId="ws-1" disabled={false} running={false} onSend={onSend} onSendSkill={off} onStop={off} onQueueAdd={off} onSetMode={off} onSetModel={off} onSetEffort={off} />);
    await act(async () => {});
    return { box: screen.getByRole('textbox'), send: () => screen.getByRole('button', { name: 'Send' }),
      sent: () => onSend.mock.calls.map(([text, more]) => ({ words: text, folders: paths(more?.contextItems), files: (more?.attachments ?? []).map((item: { path: string }) => item.path), chips: chips(more?.composerDocument) })) };
  }],
  ['New Session', async () => {
    const onCreate = vi.fn();
    vi.mocked(loadAgents).mockResolvedValue([agent]);
    within1(<NewSessionView workspaces={[workspace]} onNewWorkspace={() => {}} onCreate={onCreate} onCancel={() => {}} creating={false} />);
    await screen.findByTestId('ns-agent-picker');
    await act(async () => {});
    return { box: screen.getByTestId('ns-message-input'), send: () => screen.getByTestId('ns-send'),
      sent: () => onCreate.mock.calls.map(([what]) => ({ words: what.firstMessage, folders: paths(what.contextItems), files: (what.firstAttachments ?? []).map((item: { name: string }) => `/store/${item.name}`), chips: chips(what.composerDocument) })) };
  }],
];

beforeEach(() => {
  localStorage.clear();
  clearComposerCapabilityCaches();
  Object.defineProperties(URL, { createObjectURL: { configurable: true, value: vi.fn(() => 'blob:preview') }, revokeObjectURL: { configurable: true, value: vi.fn() } });
});
afterEach(() => { clearScopeMemory(); delete (window as { gianDesktop?: unknown }).gianDesktop; });

describe.each(BOXES)('a folder in the box of %s', (where, open) => {
  const inIm = where === 'IM';

  it.each([['dropped', byDrop], ['pasted', byPaste]] as const)('%s: a folder’s card at once, whatever its name, and it goes out as a folder', async (_how, into) => {
    const names = ['assets', 'v1.2.3', 'With a space', 'photo.png', 'Tool.app', 'link'];
    const { kinds } = desktop(Object.fromEntries(names.map(name => [name, 'folder' as const])));
    const { box, sent, send } = await open();
    // The browser gives a folder the type its name has.
    await act(async () => { into(box, names.map(name => thing(name, name === 'photo.png' ? 'image/png' : ''))); });
    await waitFor(() => expect(cards(box)).toEqual(names.map(name => `${name} · Folder · ${HOME}`)));
    expect(kinds).toHaveBeenCalledTimes(1);
    typeKeys(box, 'Look');
    await userEvent.setup().click(send());
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ folders: names.map(name => `${HOME}/${name}`), files: [] });
  });

  it('files and folders together: each is what it is, and what is gone is said, not shown', async () => {
    desktop({ assets: 'folder', 'notes.md': 'file', 'was-here': 'none', 'chart.png': 'file' });
    const { box, sent, send } = await open();
    await act(async () => { byDrop(box, [thing('notes.md', 'text/markdown'), thing('assets'), thing('was-here'), thing('chart.png', 'image/png')]); });
    await waitFor(() => expect(cards(box).some(card => card.endsWith('…'))).toBe(false));
    const shown = cards(box);
    expect(shown).toHaveLength(3);
    expect(shown).toContain(`assets · Folder · ${HOME}`);
    expect(shown.some(card => card.startsWith('notes.md') && !card.includes('Folder'))).toBe(true);
    expect(shown).toContain('picture');
    expect(screen.getByText('Couldn’t add was-here.')).toBeInTheDocument();
    await waitFor(() => expect(send()).toBeEnabled());
    await userEvent.setup().click(send());
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ folders: [`${HOME}/assets`], files: inIm ? [`${HOME}/notes.md`, `${HOME}/chart.png`] : ['/store/notes.md', '/store/chart.png'] });
  });

  it('while the answer takes time the card has no kind, the words go on, and nothing goes out without it', async () => {
    const { answer } = desktop({ assets: 'folder', 'notes.md': 'file' }, { hold: true });
    const { box, sent, send } = await open();
    typeInlineComposer(box, 'See ');
    await act(async () => { byPaste(box, [thing('assets'), thing('notes.md', 'text/markdown')]); });
    // Not for an answer that comes at once.
    expect(cards(box)).toEqual([]);
    await waitFor(() => expect(cards(box)).toEqual(['assets · …', 'notes.md · …']));
    typeKeys(box, 'and say what you think');
    expect(box).toHaveTextContent(/and say what you think$/);
    fireEvent.keyDown(box, { key: 'Enter' });
    if (where !== 'a session') expect(send()).toBeDisabled();
    expect(sent()).toEqual([]);
    expect(box).toHaveTextContent(/and say what you think$/);
    await answer();
    await waitFor(() => expect(cards(box).some(card => card.endsWith('…'))).toBe(false));
    expect(cards(box).filter(card => card.includes('Folder'))).toEqual([`assets · Folder · ${HOME}`]);
    // The words and the caret are where they were; the chips too.
    typeKeys(box, '!');
    expect(box).toHaveTextContent(/and say what you think!$/);
    if (!inIm) expect([...box.querySelectorAll<HTMLElement>('[data-reference-id]')].map(chip => [chip.textContent, chip.dataset.referenceType])).toEqual([['assets', 'context'], ['notes.md', 'attachment']]);
    await waitFor(() => expect(send()).toBeEnabled());
    await userEvent.setup().click(send());
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ folders: [`${HOME}/assets`], files: [inIm ? `${HOME}/notes.md` : '/store/notes.md'] });
    expect(sent()[0]!.words).toContain('and say what you think!');
  });

  it('taken out while it waits, it stays out', async () => {
    const { answer } = desktop({ assets: 'folder' }, { hold: true });
    const { box } = await open();
    await act(async () => { byDrop(box, [thing('assets')]); });
    await userEvent.setup().click(await within(box.closest('form')!).findByRole('button', { name: 'Remove assets' }));
    expect(cards(box)).toEqual([]);
    await answer();
    await act(async () => {});
    expect([cards(box), box.querySelector('[data-reference-id]')]).toEqual([[], null]);
  });

  // IM's cards stand beside the words, so undo has nothing to do with them.
  it.skipIf(inIm)('taken out while it waits, undo brings it back, with what it is', async () => {
    const { answer } = desktop({ assets: 'folder', 'notes.md': 'file' }, { hold: true });
    const { box, sent, send } = await open();
    await act(async () => { byDrop(box, [thing('assets'), thing('notes.md', 'text/markdown')]); });
    for (const name of ['assets', 'notes.md']) await userEvent.setup().click(await within(box.closest('form')!).findByRole('button', { name: `Remove ${name}` }));
    await answer();
    await act(async () => {});
    expect(cards(box)).toEqual([]);
    for (let step = 0; step < 4 && cards(box).length < 2; step += 1) await undo(box);
    expect(cards(box)).toHaveLength(2);
    expect(cards(box)).toContain(`assets · Folder · ${HOME}`);
    await waitFor(() => expect(send()).toBeEnabled());
    await userEvent.setup().click(send());
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ folders: [`${HOME}/assets`], files: ['/store/notes.md'], chips: ['assets: context', 'notes.md: attachment'] });
  });

  it('left while it waits: IM has the card in the end, the other boxes no chip without its folder', async () => {
    const { answer } = desktop({ assets: 'folder' }, { hold: true });
    const { box } = await open();
    typeInlineComposer(box, 'See ');
    await act(async () => { byDrop(box, [thing('assets')]); });
    typeKeys(box, 'now');
    cleanup();
    await answer();
    const again = (await open()).box;
    expect(again).toHaveTextContent('See now');
    expect(again.querySelector('[data-reference-id]')).toBeNull();
    expect(cards(again)).toEqual(inIm ? [`assets · Folder · ${HOME}`] : []);
  });

  it('65 things: there is one card for each it takes, each of its kind, and it says that there is no more room', async () => {
    const names = Array.from({ length: 65 }, (_, i) => `folder-${i}`);
    desktop(Object.fromEntries(names.map(name => [name, 'folder' as const])));
    const { box } = await open();
    await act(async () => { byDrop(box, names.map(name => thing(name))); });
    await waitFor(() => expect(cards(box)).toEqual(names.slice(0, 16).map(name => `${name} · Folder · ${HOME}`)));
    expect(screen.getByText('The Composer context limit has been reached')).toBeInTheDocument();
  });

  it('the same folder twice is one card', async () => {
    desktop({ assets: 'folder' });
    const { box } = await open();
    await act(async () => { byDrop(box, [thing('assets')]); });
    await act(async () => { byPaste(box, [thing('assets')]); });
    await waitFor(() => expect(cards(box)).toEqual([`assets · Folder · ${HOME}`]));
  });

  it.each([['an older app', { old: true }], ['an app that can’t say', { fails: true }]])('in %s it is the browser’s word, and else a file', async (_name, how) => {
    desktop({}, how);
    const { box } = await open();
    await act(async () => { byDrop(box, [thing('assets'), thing('notes.md', 'text/markdown')], ['assets']); });
    await waitFor(() => expect(cards(box)).toHaveLength(2));
    await waitFor(() => expect(cards(box).filter(card => card.includes('Folder'))).toEqual([`assets · Folder · ${HOME}`]));
  });

  it('a screenshot has no place on disk: nobody is asked', async () => {
    const { kinds } = desktop({}, { hold: true });
    const { box } = await open();
    await act(async () => { byPaste(box, [thing('image.png', 'image/png')], ''); });
    await waitFor(() => expect(cards(box)).toHaveLength(1));
    expect(kinds).not.toHaveBeenCalled();
  });
});

describe('in a browser', () => {
  it('a folder can’t be sent, as before', async () => {
    const { box } = await BOXES[1]![1]();
    await act(async () => { byDrop(box, [thing('assets')], ['assets']); });
    expect(screen.getByText('Folder references require Gian Desktop')).toBeInTheDocument();
    expect(cards(box)).toEqual([]);
  });
});

it('undo and redo know no chip that waits', async () => {
  const { answer } = desktop({ 'notes.md': 'file' }, { hold: true });
  const { box, sent, send } = await BOXES[1]![1]();
  await act(async () => { byDrop(box, [thing('notes.md', 'text/markdown')]); });
  typeKeys(box, 'words');
  await answer();
  await waitFor(() => expect(box.querySelector<HTMLElement>('[data-reference-id]')?.dataset.referenceType).toBe('attachment'));
  await undo(box);
  // Whatever the chip looks like now, the file goes out as a file.
  await waitFor(() => expect(cards(box)).toHaveLength(1));
  await userEvent.setup().click(send());
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toMatchObject({ folders: [], files: ['/store/notes.md'], chips: ['notes.md: attachment'] });
});
