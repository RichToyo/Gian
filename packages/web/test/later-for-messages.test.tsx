// The pages Later and Drafts are IM's alone (v0.8.5): messages people saved, and what they wrote in
// a channel, a DM or a thread and did not send. A session that was set aside before is a session like
// any other, and a key somebody chose for that command is free.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { isValidKeymapBinding, KEYMAP_COMMANDS, type KeymapPreferences, type SystemConfig } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeDraft } from '../src/components/composer/draft-store.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../harness/fixtures/fixture-conversations.js';
import { createRuntime, HostConversationsSidebar, HostDraftsTab, HostLaterTab } from '../src/conversations/HostConversations.js';
import { createMockLocalImExtras, fixtureLater } from '../harness/fixtures/local-im-extras-mock.js';
import { LocalImExtrasContext, type LocalImExtras } from '../src/conversations/local-im-extras.js';
import { clearScopeMemory, countDrafts, listDrafts, scopeKey, writeDraft } from '../src/conversations/scope-memory.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { NO_PARTS, type ImParts } from '../src/im-composer/model.js';
import { __resetFeedback } from '../src/feedback.js';
import { newSessionDraftStorageKey } from '../src/screenshot-drafts.js';
import { COMMANDS_SEARCH_REGISTRY } from '../src/search/registry.js';
import { ShortcutsPage } from '../src/settings/pages/ShortcutsPage.js';
import { APP_COMMANDS, getKeymap, keymapConflict, setKeymapPreferences } from '../src/shortcut-prefs.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { bootApp, here, rail, resetApp, searchRow } from './window-app.js';
import { getMockWebSockets } from './setup.js';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); });
afterEach(() => { resetApp(); clearScopeMemory(); __resetFeedback(); setKeymapPreferences(undefined); });

async function world() {
  const store = new ConversationStore(fixtureConversations());
  await act(async () => { await store.loadDirectory(); });
  return createRuntime(store, null);
}
const around = (extras: LocalImExtras, children: React.ReactNode) => (
  <LocaleProvider locale="en"><LocalImExtrasContext.Provider value={extras}>{children}</LocalImExtrasContext.Provider></LocaleProvider>
);
async function later(extras: LocalImExtras = createMockLocalImExtras({ later: fixtureLater() })) {
  const runtime = await world();
  render(around(extras, (
    <>
      <HostConversationsSidebar runtime={runtime} bots={[]} activeKey={null} actions={{ openChannel: vi.fn(), openThreads: vi.fn(), openLater: vi.fn() }} />
      <HostLaterTab runtime={runtime} bots={[]} onOpenAt={vi.fn()} />
    </>
  )));
  await act(async () => { await Promise.resolve(); });
  return userEvent.setup();
}
/** What the page has from top to bottom, and the number beside "Later". */
const rows = () => within(screen.getByTestId('im-later')).queryAllByRole('article').map(row => row.dataset.testid!.replace('later-item-', ''));
const count = () => screen.queryByTestId('im-later-count')?.textContent ?? '';
const sent = () => getMockWebSockets()[0]!.sent.map(one => JSON.parse(String(one)) as { type: string });

describe('the page Later', () => {
  it('has the saved messages, the last one on top, and counts what is not done', async () => {
    const user = await later();
    await waitFor(() => expect(rows()).toEqual(['later-build-public', 'later-build-question']));
    expect(count()).toBe('2');
    expect(screen.getByTestId('im-later')).toHaveTextContent('2 saved messages');
    await user.click(screen.getByTestId('later-done-later-build-public'));
    await waitFor(() => expect(count()).toBe('1'));
    await user.click(screen.getByTestId('later-remove-later-build-question'));
    // Nothing left: no number, neither beside "Later" nor at the top of the page.
    await waitFor(() => expect([rows(), count()]).toEqual([[], '']));
    expect(screen.getByTestId('im-later-empty')).toHaveTextContent(/^Save a message from its hover bar to come back to it here\.$/);
  });

  it('is not there on a Host that saves no messages', async () => {
    await later(createMockLocalImExtras({ without: ['later'] }));
    expect(screen.queryByTestId('im-later-entry')).toBeNull();
    expect(screen.getByTestId('im-later-gated')).toBeInTheDocument();
  });
});

describe('a session that was set aside before', () => {
  const marked = { status: 'done', later_at: ago(1), later_remind_at: ago(-3) } as const;
  const words = (id: string) => screen.getByTestId(`session-row-${id}`).textContent!.replace(`Session ${id}`, 'a session');
  const look = (id: string) => screen.getByTestId(`session-row-${id}`).className;

  it('is not on the page and in no number, and stands in its list like any other', async () => {
    localStorage.setItem('gian.v08.botsOpen', JSON.stringify(['repo:ws-1']));
    const { user } = await bootApp({ sessions: [{ id: 'alpha', ...marked }, { id: 'beta', status: 'done' }] });
    expect(count()).toBe('');
    if (screen.queryByTestId('im-later-entry')) {
      await user.click(screen.getByTestId('im-later-entry'));
      expect(screen.getByTestId('im-later')).not.toHaveTextContent('Session alpha');
    }
    await rail(user, 'bots');
    expect([words('alpha'), look('alpha')]).toEqual([words('beta'), look('beta')]);
    const menuOf = async (id: string) => {
      fireEvent.contextMenu(screen.getByTestId(`session-row-${id}`));
      const items = (await screen.findAllByRole('menuitem')).map(item => item.textContent);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      return items;
    };
    const menu = await menuOf('alpha');
    expect(menu).toEqual(await menuOf('beta'));
    expect(menu.length).toBeGreaterThan(3);
    expect(menu.join()).not.toMatch(/later/i);
  });

  it('keeps its mark: no Host is asked to change it, and the old keys do nothing', async () => {
    const { user } = await bootApp({ sessions: [{ id: 'alpha', ...marked }, { id: 'beta', status: 'done' }] });
    const socket = getMockWebSockets()[0]!;
    await user.click(await searchRow(user, 'Session alpha'));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:alpha'], 'chat:alpha']));
    expect(fireEvent.keyDown(document.body, { key: 'l', metaKey: true, shiftKey: true })).toBe(true); // nobody took it
    act(() => socket.fakeMessage({ type: 'session:updated', session: sessionContractFixture({ id: 'alpha', name: 'Session alpha', workspace_id: 'ws-1', executor: 'claude', status: 'running', later_at: null }) }));
    expect(sent().filter(one => one.type === 'session:set_later')).toEqual([]);
  });
});

describe('the command "Later"', () => {
  it('is in no list of commands, and the Hosts still know its name', () => {
    expect(APP_COMMANDS).toEqual(KEYMAP_COMMANDS.filter(command => command !== 'session.later'));
    expect(KEYMAP_COMMANDS).toContain('session.later');
    expect(COMMANDS_SEARCH_REGISTRY.map(entry => entry.command)).toEqual(APP_COMMANDS.filter(command => command !== 'app.quickSwitcher'));
    expect(COMMANDS_SEARCH_REGISTRY.flatMap(entry => entry.aliases)).not.toContain('later');
  });

  const stored: Array<[string, KeymapPreferences['bindings'], string]> = [
    ['nothing', {}, 'mod+shift+l'],
    ['a key of its own', { 'session.later': 'mod+shift+y' }, 'mod+shift+y'],
    ['no key', { 'session.later': null }, 'mod+shift+l'],
    ['the key it always had', { 'session.later': 'mod+shift+l' }, 'mod+shift+l'],
  ];
  it.each(stored)('with %s stored: another command can have its keys, and saving sends what a Host takes', async (_what, bindings, keys) => {
    const keymap: KeymapPreferences = { preset: 'default', bindings };
    act(() => setKeymapPreferences(keymap));
    expect(Object.values(getKeymap())).not.toContain(keys);
    expect(keymapConflict(keys, 'session.archive')).toBeNull();
    const patch = vi.fn();
    render(<LocaleProvider locale="en"><ShortcutsPage config={{ ...stateSyncFixture().config, keymap } as SystemConfig} patch={patch} item="shortcuts" navigate={vi.fn()} /></LocaleProvider>);
    expect(screen.queryByRole('button', { name: 'Later' })).toBeNull();
    fireEvent.click(document.querySelector('.shortcut-capture[aria-label="Archive current session"]')!);
    fireEvent.keyDown(window, { key: keys.at(-1), metaKey: true, shiftKey: true });
    expect(screen.queryByRole('alert')).toBeNull();
    // What was stored for it goes back as it was, beside the new one.
    expect(patch.mock.calls).toEqual([[{ keymap: { preset: 'default', bindings: { ...bindings, 'session.archive': keys } } }]]);
    const saved = (patch.mock.calls[0]![0] as { keymap: KeymapPreferences }).keymap.bindings;
    for (const [command, binding] of Object.entries(saved)) {
      expect(KEYMAP_COMMANDS).toContain(command);
      expect(binding === null || isValidKeymapBinding(binding)).toBe(true);
    }
  });
});

describe('the page Drafts', () => {
  const words = (text: string, more: object = {}) => ({ text, also: false, parts: NO_PARTS, key: null, mentionedBotIds: [], ...more });

  it('has what was written in IM, and nothing of a session, a new session, a bot’s page or a side chat; those wait in their own box', async () => {
    const draft = (text: string) => ({ text: `${text} store.ts assets`, attachments: [],
      document: { version: 1, segments: [{ type: 'text', text: `${text} ` }, { type: 'reference', id: 'ctx-file', label: 'store.ts', referenceType: 'context' }, { type: 'text', text: ' ' }, { type: 'reference', id: 'ctx-folder', label: 'assets', referenceType: 'context' }] },
      contextItems: [{ id: 'ctx-file', type: 'file', name: 'store.ts', path: 'src/store.ts' }, { id: 'ctx-folder', type: 'folder', name: 'assets', path: '/repo/shop/assets' }] });
    // Written before the app was opened again.
    for (const [key, text] of [['gian.composer.draft.v4.alpha', 'in a session'], ['gian.composer.draft.v4.own-bot', 'to a bot'], ['gian.composer.draft.v4.sidechat:1', 'in a side chat'], [newSessionDraftStorageKey({ kind: 'workspace', id: 'ws-1' }), 'in a new session']] as const) {
      storeDraft(key, draft(text) as unknown as Parameters<typeof storeDraft>[1]);
    }
    const before = { ...localStorage };
    const { user } = await bootApp();
    act(() => { writeDraft(scopeKey('build', null), words('in a channel')); });
    // The app has only just come up: the sidebar may not listen for drafts yet, and looks again when it does.
    expect(await screen.findByTestId('im-drafts-count')).toHaveTextContent(/^1$/);
    await user.click(screen.getByTestId('im-drafts-entry'));
    expect(within(screen.getByTestId('im-drafts')).getAllByRole('article').map(row => row.dataset.testid)).toEqual(['draft-build:']);
    expect(screen.getByTestId('im-drafts')).not.toHaveTextContent(/in a session|to a bot|in a side chat|in a new session/);
    await user.click(await searchRow(user, 'Session alpha'));
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:alpha'], 'chat:alpha']));
    const box = await waitFor(() => { const found = document.querySelector('.composer [contenteditable]'); expect(found?.textContent).toContain('in a session'); return found!.closest('.composer')!; });
    expect(box).toHaveTextContent(/in a session.*store\.ts.*assets/);
    // The page, and IM, wrote over none of them.
    for (const key of Object.keys(before).filter(name => /composer\.draft|new-session\.draft/.test(name))) expect(localStorage.getItem(key), key).toContain('ctx-folder');
  });
  const paste: ImParts = { ...NO_PARTS, pastes: [{ type: 'pastedText', id: 'p1', text: 'long', lineCount: 1, byteSize: 4 }] };
  async function drafts() {
    const runtime = await world();
    render(around(createMockLocalImExtras(), (
      <>
        <HostConversationsSidebar runtime={runtime} bots={[]} activeKey={null} actions={{ openChannel: vi.fn(), openThreads: vi.fn(), openDrafts: vi.fn() }} />
        <HostDraftsTab runtime={runtime} bots={[]} onOpenAt={vi.fn()} />
      </>
    )));
    return userEvent.setup();
  }
  const same = () => {
    const page = screen.getByTestId('im-drafts').querySelectorAll('article').length;
    expect(screen.queryByTestId('im-drafts-count')?.textContent ?? '').toBe(page ? String(page) : '');
    expect([countDrafts(), listDrafts().length]).toEqual([page, page]);
    return page;
  };

  it('with nothing empty and nothing twice', async () => {
    await drafts();
    expect(same()).toBe(0);
    act(() => { writeDraft(scopeKey('build', null), words('one')); writeDraft(scopeKey('build', null), words('one and more')); });
    expect(same()).toBe(1);
    act(() => { writeDraft(scopeKey('build', 'question'), words('in its thread')); });
    expect(same()).toBe(2);
    // Spaces, line breaks and a ticked "Also send" are no draft.
    act(() => { writeDraft(scopeKey('inbox-dm', null), words(' \n ')); writeDraft(scopeKey('build', 'other'), words('', { also: true })); });
    expect(same()).toBe(2);
    // A folded paste alone is one, and says so.
    act(() => { writeDraft(scopeKey('inbox-dm', null), words('', { parts: paste })); });
    expect(same()).toBe(3);
    expect(screen.getByTestId('draft-inbox-dm:')).toHaveTextContent('1 attachment');
  });

  it('after one was sent or thrown away', async () => {
    const user = await drafts();
    act(() => { writeDraft(scopeKey('build', null), words('one')); writeDraft(scopeKey('inbox-dm', null), words('two')); });
    expect(same()).toBe(2);
    // On its way: the words are the message's now, the box has its key only.
    act(() => { writeDraft(scopeKey('build', null), words('', { key: 'web-1' })); });
    expect(same()).toBe(1);
    await user.click(screen.getByTestId('draft-discard-inbox-dm:'));
    expect(same()).toBe(0);
    expect(screen.getByTestId('im-drafts-empty')).toBeInTheDocument();
  });
});
