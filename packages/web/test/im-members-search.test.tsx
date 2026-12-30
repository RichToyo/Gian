/**
 * v0.8.4 WS-B2: one Members control in the conversation head, the Members
 * panel (find, add, remove, roles, a Slack member's label and avatar) and the
 * Search panel as an older Host answers it (live highlighting, the sender,
 * jump to the message and its flash, in the timeline and inside a thread), with their keyboard:
 * Esc closes, Tab stays in the panel, focus goes back to the opener, and the
 * lists move with the arrow keys. The Host is a fetch stub.
 */
import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../harness/fixtures/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { GroupSlotsProvider, type GroupRuntime } from '../src/bots/groups/GroupSlotsProvider.js';
import { MenuProvider } from '../src/ui/index.js';
import { JUMP_FLASH_MS } from '../src/conversations/jump-flash.js';
import type { BotView } from '../src/bots/bots-client.js';
import { compose, finish } from './input-method.js';

type Call = { method: string; path: string; body: unknown };

const position = { channelId: 'build', epoch: 'epoch-1', revision: 4 };
const DANA_AVATAR = 'https://avatars.example.test/dana.png';
const SEARCH: Record<string, unknown[]> = {
  '/api/pa/channels/build/search': [
    { entryId: 'question', senderId: 'owner', sender: 'You', timestamp: '2026-12-20T10:00:00.000Z', snippet: 'Check the build runner before the release', rootId: null },
    { entryId: 'private-thread', senderId: 'inbox', sender: 'Inbox', timestamp: '2026-12-20T10:05:00.000Z', snippet: 'Build passed. The Windows runner is flaky.', rootId: 'question' },
  ],
};

function stubHost() {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body ?? null;
    calls.push({ method, path: url, body });
    const ok = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const [path, query] = url.split('?');
    if (method === 'GET' && path! in SEARCH) {
      const q = new URLSearchParams(query).get('q')!.toLowerCase().split(/\s+/);
      return ok({ items: (SEARCH[path!] as Array<{ snippet: string }>).filter(item => q.some(word => item.snippet.toLowerCase().includes(word))) });
    }
    if (method === 'GET' && url === '/api/remote/settings') return ok({ devices: [] });
    if (method === 'GET' && url === '/api/pa/remote-bots') return ok({ items: [] });
    if (method === 'POST' && url === '/api/pa/channels/build/hints/query') return ok({ ...position, rootId: (body as { rootId: string | null }).rootId, hints: [] });
    if (method === 'PUT' && url.startsWith('/api/pa/channels/build/members/')) {
      const input = body as { botId: string; action: string };
      return ok({ ...position, botId: input.botId, generation: 2, active: input.action === 'add' });
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }));
  return calls;
}

const bot = (id: string, name: string) => ({ id, name, icon: 'bot', color: 'blue' }) as unknown as BotView;
const LOCAL_BOTS = [bot('inbox', 'Inbox'), bot('review', 'Review'), bot('writer', 'Writer')];

/** #Build with a Slack member (a person with a label and an avatar). */
function scenes() {
  const rooms = fixtureRooms();
  rooms[0]!.directory.items[0]!.members.push({ kind: 'human', id: 'slack-dana', name: 'Dana',
    remote: { environmentId: 'env-slack', environmentName: 'Slack', remoteBotId: 'U-DANA', connected: true }, avatarUrl: DANA_AVATAR });
  return rooms;
}

async function setup({ im = true, groups = true, strict = false, more = {} as Partial<ImSurface> } = {}) {
  const calls = stubHost();
  const store = new ConversationStore(fixtureConversations(scenes()));
  await act(async () => { await store.loadDirectory(); });
  const runtime: GroupRuntime = { store, bots: LOCAL_BOTS, openChannel: vi.fn() };
  const probe = groups ? async () => ({ botExchangeCap: 3 }) : async () => { throw new Error('404'); };
  const surface = { profileOf: () => null, ...more } as unknown as ImSurface;
  const panes: RightPane[] = [];
  function View() {
    const [pane, setPane] = useState<RightPane>(null);
    return <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={next => { panes.push(next); setPane(next); }}
                             onOpenWorker={() => undefined} {...(im ? { im: surface } : {})} />;
  }
  const app = <LocaleProvider><MenuProvider><GroupSlotsProvider runtime={runtime} probe={probe}><View /></GroupSlotsProvider></MenuProvider></LocaleProvider>;
  render(strict ? <StrictMode>{app}</StrictMode> : app);
  await screen.findByTestId('timeline');
  // The Host has said whether it knows channels.
  await act(async () => {});
  return { calls, store, panes, user: userEvent.setup() };
}

const head = () => screen.getByTestId('conversation-head');

beforeEach(() => { clearScopeMemory(); localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('the conversation head', () => {
  it.each([['IM', true], ['the 0.7 view', false]])('has exactly one Members control (%s)', async (_name, im) => {
    await setup({ im });
    const controls = within(head()).getAllByRole('button').filter(button => /members/i.test(button.getAttribute('aria-label') ?? button.textContent ?? ''));
    expect(controls).toHaveLength(1);
    expect(controls[0]).toBe(screen.getByTestId('members-toggle'));
    expect(screen.queryByTestId('head-members')).toBeNull();
    expect(screen.queryByTestId('head-member-summary')).toBeNull();
    // An avatar stack and the count: you, Inbox, Review and Dana.
    const pill = screen.getByTestId('members-toggle');
    expect(pill).toHaveAccessibleName('Members: 4');
    expect(pill.querySelectorAll('.cv-members-face')).toHaveLength(3);
    expect(pill).toHaveAttribute('data-tip', 'You and 2 bots');
  });

  // v0.8.5: Threads is a tab under the head now, and the menu of the title is
  // at the far end too.
  it('puts the pill on the right with Search and the menu; Messages and Threads are tabs', async () => {
    await setup();
    const actions = within(head()).getByRole('group', { name: 'Conversation actions' });
    expect([...actions.querySelectorAll('button')].map(button => button.dataset.testid)).toEqual(['needs-jump', 'head-workers', 'members-toggle', 'head-search', 'head-more']);
    expect(within(screen.getByTestId('conversation-tabs')).getAllByRole('button').map(button => button.textContent)).toEqual(['Messages', 'Threads']);
  });
});

describe('the title’s menu has all that the menu of the row in the sidebar has', () => {
  it('marks it read while it isn’t, and leaves', async () => {
    const [markRead, leave] = [vi.fn(), vi.fn(async () => undefined)];
    const { store, user } = await setup({ more: { markRead, leave } });
    const unread = store.entry('build')!.unread;
    expect(unread).toBeGreaterThan(0);
    await user.click(screen.getByTestId('head-title-menu'));
    const names = () => within(screen.getByTestId('head-menu')).getAllByRole('menuitem').map(item => item.textContent);
    expect(names()).toEqual(['View details', 'Mark as read', 'Leave channel']);
    await user.click(screen.getByTestId('head-menu-read'));
    expect(markRead).toHaveBeenCalledWith('build');
    expect(screen.queryByTestId('head-menu')).toBeNull();
  });
});

describe('a DM has no Members control (v0.8.4)', () => {
  /** One mounted view, as an IM pane is: the conversation and its pane are props. */
  async function openDm({ im = true, pane: first = null as RightPane, keepPane = false } = {}) {
    stubHost();
    const store = new ConversationStore(fixtureConversations(scenes()));
    await act(async () => { await store.loadDirectory(); });
    const surface = { profileOf: () => null } as unknown as ImSurface;
    const panes: RightPane[] = [];
    let show!: (channelId: string) => void;
    function View() {
      const [channelId, setChannelId] = useState('inbox-dm');
      const [pane, setPane] = useState<RightPane>(first);
      show = setChannelId;
      return <ConversationView store={store} channelId={channelId} bots={new Map()} pane={pane} onPane={next => { panes.push(next); if (!keepPane) setPane(next); }}
                               onOpenWorker={() => undefined} {...(im ? { im: surface } : {})} />;
    }
    const runtime: GroupRuntime = { store, bots: LOCAL_BOTS, openChannel: vi.fn() };
    render(<LocaleProvider><GroupSlotsProvider runtime={runtime} probe={async () => ({ botExchangeCap: 3 })}><View /></GroupSlotsProvider></LocaleProvider>);
    await waitFor(() => expect(head()).toHaveTextContent('Inbox'));
    return { panes, show: (channelId: string) => act(() => { show(channelId); }), user: userEvent.setup() };
  }
  const noMembers = () => {
    expect(screen.queryByTestId('members-toggle')).toBeNull();
    expect(screen.queryByTestId('members-popover')).toBeNull();
    expect(screen.queryByTestId('conversation-members-pane')).toBeNull();
    expect(document.querySelector('.cv-members-pill, .cv-members-stack')).toBeNull();
  };

  it.each([['IM', true], ['the 0.7 view', false]])('shows no pill (%s)', async (_name, im) => {
    await openDm({ im });
    noMembers();
    expect(within(head()).queryAllByRole('button', { name: /member/i })).toEqual([]);
  });

  it('offers no way in from the title menu or the details drawer', async () => {
    const { user } = await openDm();
    await user.click(screen.getByTestId('head-title-menu'));
    expect(screen.queryByRole('menuitem', { name: /member/i })).toBeNull();
    await user.click(screen.getByTestId('head-menu-details'));
    await screen.findByTestId('conversation-info-pane');
    expect(screen.queryByTestId('info-manage-members')).toBeNull();
    noMembers();
  });

  it('closes a Members panel it was handed instead of showing it', async () => {
    const { panes } = await openDm({ pane: { kind: 'members' } });
    noMembers();
    expect(panes).toEqual([null]);
  });

  it('never draws the panel, not even until the pane is closed', async () => {
    const { panes } = await openDm({ pane: { kind: 'members' }, keepPane: true });
    expect(panes[0]).toBeNull();
    noMembers();
  });

  it('closes the panel when you go from a channel to a DM', async () => {
    const { user, show, panes } = await openDm();
    show('build');
    await user.click(await screen.findByTestId('members-toggle'));
    expect(screen.getByTestId('members-popover')).toBeInTheDocument();
    show('inbox-dm');
    await waitFor(() => expect(panes.at(-1)).toBeNull());
    noMembers();
    show('build');
    expect(await screen.findByTestId('members-toggle')).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('the pill in a narrow head (v0.8.4)', () => {
  // jsdom has no layout; the browser probe measures the boxes. These are the
  // rules it depends on.
  const rule = (file: string, selector: string) => {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const at = css.indexOf(`${selector} {`);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    return css.slice(at, css.indexOf('}', at));
  };

  it('keeps its size, and so does everything at the far end', () => {
    expect(rule('src/styles/controls.css', '.ui-btn')).toContain('flex: none');
    expect(rule('src/styles/content-head.css', '.content-head-actions')).toContain('flex: none');
  });

  it('lets the title give way', () => {
    for (const selector of ['.content-head-name', '.content-head-title']) expect(rule('src/styles/content-head.css', selector), selector).toContain('min-width: 0');
    // Nor does what no longer fits stick out over the button beside it.
    expect(rule('src/styles/content-head.css', '.content-head-title')).toContain('overflow: hidden');
    expect(rule('src/styles/content-head.css', 'h2.content-head-name, .content-head-title > h2')).toMatch(/overflow: hidden;.*text-overflow: ellipsis; white-space: nowrap/);
  });
});

describe('the Members panel', () => {
  it('lists everyone with roles, a Slack member with its label and avatar, and finds people as you type', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('members-toggle'));
    const panel = screen.getByTestId('members-popover');
    const members = () => [...panel.querySelectorAll('li.cv-mp-row')];
    expect(screen.getByTestId('members-search')).toHaveFocus();
    expect(screen.getByTestId('members-toggle')).toHaveAttribute('aria-pressed', 'true');
    expect(within(panel).getByTestId('member-owner')).toHaveTextContent('YouOwner');
    expect(within(panel).getByTestId('member-inbox')).toHaveTextContent('InboxBot');
    const dana = within(panel).getByTestId('member-slack-dana');
    expect(dana).toHaveTextContent('Dana');
    expect(dana).toHaveTextContent('Person');
    expect(dana).toHaveTextContent('Slack');
    expect(dana.querySelector('img')).toHaveAttribute('src', DANA_AVATAR);
    // Only bots can be removed; nobody removes you or a person here.
    expect(within(panel).queryByTestId('member-remove-owner')).toBeNull();
    expect(within(panel).queryByTestId('member-remove-slack-dana')).toBeNull();
    expect(within(panel).getByTestId('member-remove-review')).toBeInTheDocument();
    // Only who is in it: a bot that isn't yet is behind "Add member".
    expect(within(panel).queryByText('Writer')).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Add member' })).toBeEnabled();

    const heading = () => within(panel).getByRole('heading', { name: /^In this conversation/ });
    const total = members().length;
    expect(heading()).toHaveTextContent(`In this conversation · ${total}`);
    expect(heading()).not.toHaveTextContent(' of ');
    await user.type(screen.getByTestId('members-search'), 'rev');
    expect(within(panel).getByTestId('member-review')).toBeInTheDocument();
    // While finding: "N of M"; cleared, back to "M".
    expect(heading()).toHaveTextContent(`In this conversation · ${members().length} of ${total}`);
    expect(members().length).toBeLessThan(total);
    expect(within(panel).queryByTestId('member-inbox')).toBeNull();
    await user.clear(screen.getByTestId('members-search'));
    expect(heading()).toHaveTextContent(`In this conversation · ${total}`);
    expect(heading()).not.toHaveTextContent(' of ');
    await user.type(screen.getByTestId('members-search'), 'slack');
    expect(within(panel).getByTestId('member-slack-dana')).toBeInTheDocument();
    expect(within(panel).queryByTestId('member-review')).toBeNull();
    await user.clear(screen.getByTestId('members-search'));
    await user.type(screen.getByTestId('members-search'), 'zzz');
    expect(within(panel).getByTestId('members-no-match')).toHaveTextContent('No one matches “zzz”.');
  });

  it('adds and removes bots with the channel membership operation, by mouse and by keyboard', async () => {
    const { user, calls } = await setup();
    await user.click(screen.getByTestId('members-toggle'));
    const panel = screen.getByTestId('members-popover');
    await user.click(within(panel).getByTestId('member-remove-review'));
    await waitFor(() => expect(calls.find(call => call.method === 'PUT' && call.path === '/api/pa/channels/build/members/review')?.body)
      .toMatchObject({ channelId: 'build', epoch: 'epoch-1', botId: 'review', action: 'remove' }));
    // Keyboard: find Writer, ↓ into the list, Enter adds it.
    await waitFor(() => expect(within(panel).getByTestId('members-add')).toBeEnabled());
    const search = screen.getByTestId('members-search');
    await user.click(search);
    await user.type(search, 'wri');
    await user.keyboard('{ArrowDown}');
    expect(within(panel).getByTestId('member-add-writer')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(calls.find(call => call.path === '/api/pa/channels/build/members/writer')?.body).toMatchObject({ action: 'add', botId: 'writer' }));
    // Delete on a member's row removes it.
    await waitFor(() => expect(within(panel).getByTestId('members-add')).toBeEnabled());
    await user.clear(search);
    await user.type(search, 'inbox');
    await user.keyboard('{ArrowDown}');
    expect(within(panel).getByTestId('member-inbox')).toHaveFocus();
    await user.keyboard('{Delete}');
    await waitFor(() => expect(calls.find(call => call.path === '/api/pa/channels/build/members/inbox')?.body).toMatchObject({ action: 'remove' }));
  });

  it('closes with Esc, keeps Tab inside, and gives focus back to the pill', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('members-toggle'));
    const card = screen.getByTestId('conversation-members-pane');
    const focusables = [...card.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')];
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    // ↑ / ↓ walk the rows; ↑ from the first goes back to the find box.
    screen.getByTestId('members-search').focus();
    await user.keyboard('{ArrowDown}');
    expect(within(card).getByTestId('member-owner')).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(within(card).getByTestId('member-inbox')).toHaveFocus();
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(screen.getByTestId('members-search')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('conversation-members-pane')).toBeNull();
    expect(screen.getByTestId('members-toggle')).toHaveFocus();
  });

  it('puts focus in the find box and keeps it there under StrictMode, and gives it back on close', async () => {
    // StrictMode re-runs effects on a mounted panel (as the app does in
    // development); that must not pull focus back to the pill.
    const { user } = await setup({ strict: true });
    await user.click(screen.getByTestId('members-toggle'));
    expect(screen.getByTestId('members-search')).toHaveFocus();
    await user.keyboard('rev');
    expect(within(screen.getByTestId('conversation-members-pane')).queryByTestId('member-inbox')).toBeNull();
    // A word of an input method filters when it is done; its Escape is not the panel's.
    const words = screen.getByTestId<HTMLInputElement>('members-search');
    await user.clear(words);
    compose(words, ['x', 'xy']);
    expect(within(screen.getByTestId('conversation-members-pane')).getByTestId('member-inbox')).toBeInTheDocument();
    fireEvent.keyDown(words, { key: 'Escape', keyCode: 229 });
    fireEvent.keyDown(screen.getByTestId('conversation-members-pane'), { key: 'Escape', keyCode: 229 });
    finish(words, 'xy', null);
    expect(within(screen.getByTestId('conversation-members-pane')).queryByTestId('member-inbox')).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('members-toggle')).toHaveFocus();
    await user.click(screen.getByTestId('head-search'));
    expect(screen.getByTestId('conversation-search-input')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('head-search')).toHaveFocus();
  });

  it('is a read-only list on a Host without channels', async () => {
    const { user } = await setup({ groups: false });
    await user.click(screen.getByTestId('members-toggle'));
    const panel = screen.getByTestId('members-popover');
    expect(within(panel).getByTestId('member-slack-dana')).toHaveTextContent('Slack');
    expect(within(panel).queryByTestId(/^member-remove-/)).toBeNull();
    expect(within(panel).queryByTestId(/^member-add-/)).toBeNull();
    expect(within(panel).getByTestId('members-read-only')).toBeInTheDocument();
  });

  it('opens from the details drawer’s Manage members', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('head-title-menu'));
    await user.click(screen.getByTestId('head-menu-details'));
    await user.click(await screen.findByTestId('info-manage-members'));
    expect(screen.getByTestId('members-popover')).toBeInTheDocument();
    expect(screen.queryByTestId('conversation-info-pane')).toBeNull();
  });
});

describe('the Search panel', () => {
  /** The words marked in a result: they show which words the answer on screen is for. */
  const marked = (testId: string) => within(screen.getByTestId(testId)).getAllByTestId('search-hit').map(mark => mark.textContent);

  it('highlights every word live, counts the results, and filters by sender', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('head-search'));
    const input = screen.getByTestId('conversation-search-input');
    expect(input).toHaveFocus();
    expect(screen.getByTestId('search-status')).toHaveTextContent('Type to find messages and file names');
    await user.type(input, 'runner flaky');
    // The first letters find the same two: what counts is the answer to all the words.
    await waitFor(() => expect(marked('search-result-private-thread')).toEqual(['runner', 'flaky']));
    expect(marked('search-result-question')).toEqual(['runner']);
    const thread = screen.getByTestId('search-result-private-thread');
    expect(within(thread).getByTestId('search-thread-private-thread')).toHaveTextContent('In a thread');
    expect(screen.getByTestId('search-status')).toHaveTextContent('2 results');
    // Newest first.
    expect([...screen.getByTestId('search-results').children].map(child => (child as HTMLElement).dataset.testid))
      .toEqual(['search-result-private-thread', 'search-result-question']);
    // From: Inbox only, then anyone again.
    await user.click(screen.getByTestId('search-from'));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: /Inbox$/ }));
    await waitFor(() => expect(screen.queryByTestId('search-result-question')).toBeNull());
    expect(screen.getByTestId('search-status')).toHaveTextContent('1 result');
    await user.click(screen.getByTestId('search-from'));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: 'Anyone' }));
    expect(await screen.findByTestId('search-result-question')).toBeInTheDocument();
  });

  it('jumps to a timeline message and flashes it for a moment', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('head-search'));
    await user.type(screen.getByTestId('conversation-search-input'), 'release');
    await waitFor(() => expect(marked('search-result-question')).toEqual(['release']));
    await user.click(screen.getByTestId('search-result-question'));
    const row = screen.getByTestId('timeline').querySelector<HTMLElement>('[data-entry-id="question"]')!;
    await waitFor(() => expect(row).toHaveAttribute('data-focused', 'true'));
    expect(row).toHaveAttribute('data-flash', 'true');
    expect(row).toHaveFocus();
    await waitFor(() => expect(row).not.toHaveAttribute('data-flash'), { timeout: JUMP_FLASH_MS + 1500 });
    // The jump tint goes with the flash: nothing static is left.
    expect(row).not.toHaveAttribute('data-focused');
  });

  it('jumps to a reply inside its thread and flashes it there', async () => {
    const { user, panes } = await setup();
    await user.click(screen.getByTestId('head-search'));
    await user.type(screen.getByTestId('conversation-search-input'), 'flaky');
    await waitFor(() => expect(marked('search-result-private-thread')).toEqual(['flaky']));
    await user.click(screen.getByTestId('search-result-private-thread'));
    expect(panes.at(-1)).toEqual({ kind: 'thread', rootId: 'question', focusEntryId: 'private-thread', from: { kind: 'search' } });
    const pane = await screen.findByTestId('thread-pane');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="private-thread"]')).toHaveAttribute('data-flash', 'true'));
    expect(pane.querySelector('[data-entry-id="private-thread"]')).toHaveAttribute('data-focused', 'true');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="private-thread"]')).not.toHaveAttribute('data-flash'), { timeout: JUMP_FLASH_MS + 1500 });
    expect(pane.querySelector('[data-entry-id="private-thread"]')).not.toHaveAttribute('data-focused');
  });

  it('has no resting jump tint, and under reduced motion shows the flash without animation (it still clears)', () => {
    const base = readFileSync('src/styles/conversations.css', 'utf8');
    const panels = ['src/styles/message-row.css', '../chat-ui/styles/message-row.css'].map(sheet => readFileSync(sheet, 'utf8')).join('\n');
    // No static background on a focused row: only the flash colours it.
    expect(base).not.toMatch(/\.cv-msg\[data-focused="true"\]\s*\{/);
    expect(panels).not.toMatch(/\[data-focused="true"\]\s*\{/);
    // The fade has no end colour, so it lands on the row's own background.
    const keyframes = /@keyframes cv-jump-flash \{([\s\S]*?)\n\}/.exec(panels)![1]!;
    expect(keyframes).not.toMatch(/100%[^}]*background/);
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(panels)![1]!;
    expect(reduced).toMatch(/\.cv-msg\[data-flash="true"\]\s*\{[^}]*background-color: var\(--accent-soft\)/);
    expect(panels).toContain('animation: cv-jump-flash var(--time-flash)');
  });

  it('moves through the results with the arrow keys, opens one with Enter, and closes with Esc', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('head-search'));
    const input = screen.getByTestId('conversation-search-input');
    await user.type(input, 'runner');
    await waitFor(() => expect(marked('search-result-private-thread')).toEqual(['runner']));
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('search-result-private-thread')).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('search-result-question')).toHaveFocus();
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(input).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('conversation-search-pane')).toBeNull();
    expect(screen.getByTestId('head-search')).toHaveFocus();
    // Again, then Enter on a result jumps to it.
    await user.click(screen.getByTestId('head-search'));
    await user.type(screen.getByTestId('conversation-search-input'), 'release');
    await waitFor(() => expect(marked('search-result-question')).toEqual(['release']));
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(screen.getByTestId('timeline').querySelector('[data-entry-id="question"]')).toHaveAttribute('data-flash', 'true'));
  });
});
