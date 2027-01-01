// v0.8.8: a session's box and New Session have one draft in all windows. What
// another window stores shows here at once, a draft that went out there is
// gone here, and a box somebody is writing in keeps its words.
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerDocument, MessageContextItem, Session, UserAgentStatus, Workspace } from '@gian/shared';
import { Composer } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { draftAuthor, readStoredDraft, storeDraft } from '../src/components/composer/draft-store.js';
import { joinDocuments } from '../src/components/composer/shared-draft.js';
import { useStoredDraft } from '../src/components/composer/use-composer-draft.js';
import { loadAgents, uploadAttachment } from '../src/api.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { createOperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import { OperationDispatcherProvider, OperationStoreProvider } from '../src/operations/use-operations.js';
import { NewSessionView, newSessionDraftStorageKey } from '../src/views/new-session-view.js';
import { press, typeInlineComposer, typeKeys } from './inline-composer-test-utils.js';
import { THIS_PAGE } from '../src/other-pages.js';
import { browserLocks, writtenElsewhere } from './other-window.js';

vi.mock('../src/desktop-bridge.js', () => ({ desktopBridge: () => undefined }));
vi.mock('../src/api.js', async original => ({
  ...await original<typeof import('../src/api.js')>(),
  loadAgents: vi.fn(), peekAgents: vi.fn(() => null), loadSettings: vi.fn(async () => null), uploadAttachment: vi.fn(),
  loadProxyModels: vi.fn(async () => []), loadProxyCapabilities: vi.fn(async () => ({ protocolVersion: 'test', models: [], modes: [], slashCommands: [] })),
  loadSlashCommands: vi.fn(async () => []), loadSessionSlashCommands: vi.fn(async () => []), loadNativeConfig: vi.fn(async () => null),
  loadResolvedProxyCatalog: vi.fn(async () => ({ catalogRevision: 'resolved', input: [{ type: 'text' }], configOptions: [], slashCommands: [], resolvedDefaults: { sessionConfig: {}, turnConfig: {} } })),
}));

const folder: MessageContextItem = { type: 'folder', id: 'f1', path: '/work/app', name: 'app' };
const chip = (id: string, label: string, referenceType: 'context' | 'attachment' = 'context') => ({ type: 'reference' as const, id, referenceType, label });
const text = (value: string) => ({ type: 'text' as const, text: value });
const doc = (...segments: ComposerDocument['segments']): ComposerDocument => ({ version: 1, segments });
const picture = { id: 'a1', path: '/store/shot.png', name: 'shot.png', mime: 'image/png', size: 10 };
const settle = () => act(async () => { await new Promise(go => setTimeout(go, 0)); });

beforeEach(() => {
  localStorage.clear();
  clearComposerCapabilityCaches();
  vi.mocked(uploadAttachment).mockReset();
  Object.defineProperties(URL, { createObjectURL: { configurable: true, value: vi.fn(() => 'blob:here') }, revokeObjectURL: { configurable: true, value: vi.fn() } });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the words of two drafts', () => {
  it('stand under each other, and nothing twice', () => {
    expect(joinDocuments(doc(text('here')), doc(text('there '), chip('f1', 'app')), true).segments).toEqual([text('here\n\nthere '), chip('f1', 'app')]);
    // Only what is not here: a chip, without the words that are.
    expect(joinDocuments(doc(text('see all of it')), doc(text('all of it'), chip('f1', 'app')), true).segments).toEqual([text('see all of it'), chip('f1', 'app'), text(' ')]);
    expect(joinDocuments(doc(text('here')), doc(text('older words'), chip('f1', 'app')), false).segments).toEqual([text('here'), chip('f1', 'app'), text(' ')]);
    const same = doc(text('here'), chip('f1', 'app'));
    expect(joinDocuments(same, doc(text('here'), chip('f1', 'app')), true)).toBe(same);
  });

  it('are not written back as they were before, by a window that draws slowly', () => {
    let newest = ['some'];
    const store = vi.fn();
    const { result, rerender } = renderHook(({ parts }) => useStoredDraft(parts, () => newest, store, [], true), { initialProps: { parts: newest } });
    // Two letters came from the other window, and only the first is drawn.
    newest = ['some w'];
    result.current.took(newest);
    newest = ['some wo'];
    result.current.took(newest);
    rerender({ parts: ['some w'] });
    rerender({ parts: ['some wo'] });
    expect(store).not.toHaveBeenCalled();
    newest = ['some words'];
    rerender({ parts: ['some words'] });
    expect(store.mock.calls).toEqual([[['some words']]]);
  });

  it('stay the other window\'s when only a file is added here', () => {
    localStorage.setItem('box', JSON.stringify({ text: 'theirs', by: 'another-window' }));
    expect(readStoredDraft('box')).toEqual({ text: 'theirs' });
    storeDraft('box', { text: 'theirs', contextItems: [folder] });
    expect(draftAuthor('box')).toBe('another-window');
    storeDraft('box', { text: 'theirs, and mine', contextItems: [folder] });
    expect(draftAuthor('box')).toBe(THIS_PAGE);
    expect(JSON.parse(localStorage.getItem('box')!)).toMatchObject({ text: 'theirs, and mine', by: THIS_PAGE });
  });
});

describe('the box of a session', () => {
  const session = (id: string) => ({
    id, name: id, type: 'coding', workspace_id: 'w1', executor: 'codex', model: 'gpt-5.6-sol', approval_mode: 'ask', thinking_effort: 'medium', active_channel: 'web',
    status: 'done', archived: 0, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [], created_at: '2026-07-29T00:00:00.000Z', updated_at: '2026-07-29T00:00:00.000Z',
  } as unknown as Session);
  const key = (id = 'one') => `gian.composer.draft.v4.${id}`;
  const stored = (id = 'one') => JSON.parse(localStorage.getItem(key(id)) ?? 'null') as { text: string; attachments: unknown[]; contextItems: MessageContextItem[] } | null;
  const draft = (words: string, more: { attachments?: unknown[]; contextItems?: MessageContextItem[]; by?: string } = {}) => ({
    text: words, attachments: [], contextItems: [], by: 'another-window', ...more,
    document: doc(...(words ? [text(words)] : []), ...((more.attachments ?? []) as Array<typeof picture>).map(item => chip(item.id, item.name, 'attachment')), ...(more.contextItems ?? []).map(item => chip(item.id, 'app'))),
  });
  function open(id = 'one') {
    const onSend = vi.fn();
    const store = createOperationStore();
    const dispatcher = createOperationDispatcher({ store });
    const element = (at: string) => (
      <LocaleProvider locale="en">
        <OperationStoreProvider store={store}>
          <OperationDispatcherProvider dispatcher={dispatcher}>
            <Composer session={session(at)} executor="codex" workspaceId="w1" disabled={false} running={false} onSend={onSend} onStop={vi.fn()} onSetMode={vi.fn()} />
          </OperationDispatcherProvider>
        </OperationStoreProvider>
      </LocaleProvider>
    );
    const view = render(element(id));
    return { onSend, box: screen.getByRole('textbox'), show: (at: string) => view.rerender(element(at)), close: view.unmount };
  }

  it('has what another window writes there, with its files and folders, and nothing after it was sent there', async () => {
    const { box, onSend } = open();
    writtenElsewhere(key(), draft('look at'));
    expect(box).toHaveTextContent('look at');
    writtenElsewhere(key(), draft('look at this', { attachments: [picture], contextItems: [folder] }));
    await settle();
    expect(box).toHaveTextContent('look at this');
    const files = screen.getByTestId('composer-files');
    expect(files.children).toHaveLength(2);
    // It is this window's draft as well: Enter sends all of it.
    act(() => { press(box, 'Enter'); });
    expect(onSend).toHaveBeenCalledWith('look at this', expect.objectContaining({ attachments: [expect.objectContaining({ path: picture.path })], contextItems: [folder] }));
    await settle();
    expect(stored()).toBeNull();
    writtenElsewhere(key(), draft('another one', { contextItems: [folder] }));
    writtenElsewhere(key(), null);
    await settle();
    expect(box.textContent).toBe('');
    expect(screen.queryByTestId('composer-files')).toBeNull();
    act(() => { press(box, 'Enter'); });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('writes nothing back: what it read may not be the newest any more', async () => {
    localStorage.setItem(key(), JSON.stringify(draft('from before', { contextItems: [folder] })));
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const { show, close } = open();
    await settle();
    show('two');
    await settle();
    show('one');
    await settle();
    set.mockClear();
    writtenElsewhere(key(), draft('from before, and on', { contextItems: [folder] }));
    await settle();
    expect(set.mock.calls.filter(([at]) => at === key())).toHaveLength(1); // the other window's
    close();
    expect(set.mock.calls.filter(([at]) => at === key())).toHaveLength(1);
    expect(remove.mock.calls.filter(([at]) => at === key())).toEqual([]);
  });

  it('carries on with its own letters from there', async () => {
    const { box } = open();
    writtenElsewhere(key(), draft('from there'));
    await settle();
    typeInlineComposer(box, ', from here');
    await settle();
    expect(stored()?.text).toBe('from there, from here');
  });

  it('keeps the words somebody is writing: another window\'s words and files come when they stop', async () => {
    const { box } = open();
    act(() => box.focus());
    fireEvent.keyDown(box, { key: 'm' });
    typeKeys(box, 'mine');
    writtenElsewhere(key(), draft('from there', { attachments: [picture] }));
    await settle();
    expect(box.textContent).toBe('mine');
    typeKeys(box, ' and more');
    await settle();
    expect([box.textContent, stored()?.text]).toEqual(['mine and more', 'mine and more']);
    act(() => box.blur());
    await settle();
    expect(stored()?.text.split('\n\n')).toEqual(['mine and more', 'from there']);
    expect(stored()?.attachments).toEqual([picture]);
    expect(within(screen.getByTestId('composer-files')).getByRole('img', { name: /shot/ })).toBeInTheDocument();
  });

  it('takes only the file when the words there are its own, a letter behind', async () => {
    const { box } = open();
    act(() => box.focus());
    fireEvent.keyDown(box, { key: 'm' });
    typeKeys(box, 'see');
    await settle();
    const by = (JSON.parse(localStorage.getItem(key())!) as { by: string }).by;
    typeKeys(box, ' it');
    // A file somebody dropped in the other window has arrived in the store.
    writtenElsewhere(key(), draft('se', { attachments: [picture], by }));
    act(() => box.blur());
    await settle();
    expect(stored()?.text.trim()).toBe('see it');
    expect(stored()?.attachments).toEqual([picture]);
  });

  it('takes what it missed along when the box goes to another session, or goes away', async () => {
    const { box, show, close } = open();
    act(() => box.focus());
    for (const [id, leave] of [['one', () => show('two')], ['two', close]] as const) {
      fireEvent.keyDown(box, { key: 'm' });
      typeKeys(box, `mine in ${id}`);
      writtenElsewhere(key(id), draft(`there in ${id}`));
      act(leave);
      await settle();
      expect(stored(id)?.text).toBe(`mine in ${id}\n\nthere in ${id}`);
    }
    expect(stored('two')?.text).not.toContain('one');
  });

  it('keeps a file that is still on its way from here when the other window writes on', async () => {
    let arrive!: (file: typeof picture) => void;
    vi.mocked(uploadAttachment).mockImplementation(() => new Promise(go => { arrive = go as never; }));
    const { box } = open();
    typeInlineComposer(box, 'here is ');
    const event = new Event('paste', { bubbles: true, cancelable: true });
    const file = new File(['x'], 'shot.png', { type: 'image/png' });
    Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }], files: [file], types: ['Files'], getData: () => '' } });
    act(() => { box.dispatchEvent(event); });
    act(() => box.blur());
    await settle();
    expect(stored()?.attachments).toEqual([]);
    writtenElsewhere(key(), draft('here is the picture '));
    await settle();
    expect(box).toHaveTextContent('here is the picture');
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalled());
    await act(async () => { arrive(picture); });
    await settle();
    expect(stored()?.text.trim()).toBe('here is the picture');
    expect(stored()?.attachments).toEqual([expect.objectContaining({ path: picture.path })]);
  });
});

describe('New Session', () => {
  const agent = (id: string, name: string) => ({
    id, name, pluginId: 'codex', proxy: 'codex', cliPath: '/bin/codex', proxyName: 'Codex', ready: true, defaults: { model: '', thinking: '', mode: '' }, runtimeProfile: null,
    officialInstallUrl: 'https://example.invalid', cli: { state: 'ready', path: '/bin/codex', version: '1.0.0', source: 'path' },
    plugin: { state: 'ready', path: '/proxy/codex', version: '0.1.0', source: 'github-release', defaults: { model: '', thinking: '', mode: '' } },
  } as unknown as UserAgentStatus);
  const workspace = (id: string): Workspace => ({ id, name: id, path: `/tmp/${id}`, sort_order: 0, hidden: 0, pinned: 0, created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z' });
  const key = newSessionDraftStorageKey({ kind: 'workspace', id: 'ws-1' });
  const stored = () => JSON.parse(localStorage.getItem(key) ?? 'null') as { message: string; agentId?: string; sessionName?: string } | null;
  const draft = (message: string, more: object = {}) => ({ workspaceId: 'ws-1', message, document: doc(text(message)), agentId: 'a1', executor: 'codex', by: 'another-window', ...more });
  async function open(props: Partial<React.ComponentProps<typeof NewSessionView>> = {}) {
    vi.mocked(loadAgents).mockResolvedValue([agent('a1', 'First'), agent('a2', 'Second')]);
    const onCreate = vi.fn();
    const store = createOperationStore();
    const element = (more: Partial<React.ComponentProps<typeof NewSessionView>> = {}) => (
      <LocaleProvider locale="en">
        <OperationStoreProvider store={store}>
          <OperationDispatcherProvider dispatcher={createOperationDispatcher({ store })}>
            <NewSessionView workspaces={[workspace('ws-1'), workspace('ws-2')]} onNewWorkspace={() => {}} onCreate={onCreate} onCancel={() => {}} creating={false} {...props} {...more} />
          </OperationDispatcherProvider>
        </OperationStoreProvider>
      </LocaleProvider>
    );
    const view = render(element());
    await screen.findByTestId('ns-agent-picker');
    await settle();
    return { onCreate, box: screen.getByTestId('ns-message-input'), again: (more: Partial<React.ComponentProps<typeof NewSessionView>>) => view.rerender(element(more)), close: view.unmount };
  }

  it('has the words, the name and the agent of the other window, and none of it once the session is made there', async () => {
    localStorage.setItem(key, JSON.stringify(draft('build')));
    const { box } = await open();
    writtenElsewhere(key, draft('build the page', { sessionName: 'Page', agentId: 'a2' }));
    await settle();
    expect(box).toHaveTextContent('build the page');
    expect(screen.getByDisplayValue('Page')).toBeInTheDocument();
    expect(screen.getByTestId('ns-agent-picker')).toHaveTextContent('Second');
    writtenElsewhere(key, null);
    await settle();
    expect(box.textContent).toBe('');
    expect(screen.queryByDisplayValue('Page')).toBeNull();
  });

  it('stores only what somebody does here, not what it falls back to on its own', async () => {
    localStorage.setItem(key, JSON.stringify(draft('build', { model: 'a-model-nobody-has' })));
    const { box } = await open();
    writtenElsewhere(key, draft('build this', { model: 'a-model-nobody-has' }));
    await settle();
    expect(stored()).toEqual(draft('build this', { model: 'a-model-nobody-has' }));
    act(() => box.focus());
    fireEvent.keyDown(box, { key: '!' });
    typeKeys(box, '!');
    await settle();
    expect(stored()?.message).toBe('build this!');
  });

  it('makes one session: while it is being made in one window the other can\'t send the draft', async () => {
    const locks = browserLocks();
    try {
      localStorage.setItem(key, JSON.stringify(draft('build')));
      const { box, onCreate } = await open();
      // A window that is there holds its lock.
      void navigator.locks.request('gian.page:another-window', () => new Promise(() => {}));
      await settle();
      writtenElsewhere(`gian.sending.v1.${key}`, 'another-window');
      await settle();
      expect(screen.getByTestId('ns-send')).toBeDisabled();
      act(() => { press(box, 'Enter'); });
      await settle();
      expect(onCreate).not.toHaveBeenCalled();
      // It goes away in the middle: the draft can be sent from here.
      locks.close('another-window');
      await settle();
      expect(localStorage.getItem(`gian.sending.v1.${key}`)).toBeNull();
      act(() => { press(box, 'Enter'); });
      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    } finally { locks.remove(); }
  });

  it('says so itself while it makes one, and takes it back when that failed', async () => {
    const { again } = await open();
    const at = `gian.sending.v1.${key}`;
    expect(localStorage.getItem(at)).toBeNull();
    again({ creating: true });
    await settle();
    expect(localStorage.getItem(at)).toMatch(/\w{8}/);
    again({ creating: false, createError: 'No.' });
    await settle();
    expect(localStorage.getItem(at)).toBeNull();
  });
});
