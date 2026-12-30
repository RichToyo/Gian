// v0.8.2 WS-5b (im.md §7, §5, §6): the IM hover bar keeps the quick
// reactions, Add reaction and Reply in thread on the bar and moves the rest
// into ⋯ More. The menu is per role (your own message: Edit and Delete…;
// a bot's: neither), works from the keyboard (arrows, Esc back to ⋯), and
// sits over the rows like the bar, so hovering never changes a row's height.
// The sidebar row ⋯ actions (WS-5a seam) mark a conversation read through the
// existing reads route and leave a channel through the members route.
import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../harness/fixtures/fixture-conversations.js';
import { leaveConversation, markConversationRead } from '../src/conversations/HostConversations.js';
import { RIGHT_PANE_MIN } from '../src/workbench/fit.js';
import { LocalImExtrasContext } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras } from '../harness/fixtures/local-im-extras-mock.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { MenuProvider } from '../src/ui/index.js';
import { chosenItem } from './ui.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
afterEach(() => { clearScopeMemory(); vi.unstubAllGlobals(); });

const surface: ImSurface = { profileOf: () => null };

async function mount(options: { pane?: { kind: 'thread'; rootId: string }; im?: boolean } = {}) {
  const adapter = fixtureConversations(fixtureRooms() as never);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], ['review', { id: 'review', name: 'Review' }]]);
  const onPane = vi.fn();
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={createMockLocalImExtras()}>
        <MenuProvider>
          <ConversationView store={store} channelId="build" bots={bots} pane={options.pane ?? null} onPane={onPane} onOpenWorker={() => undefined}
                            im={options.im === false ? null : surface} />
        </MenuProvider>
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  const root = await screen.findByTestId('conversation-build');
  await within(within(root).getByTestId('post-question')).findByText('Check the build');
  return { root, onPane, user: userEvent.setup() };
}

const menuItems = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
const labels = (menu: HTMLElement) => menuItems(menu).map(item => item.textContent);

describe('the hover bar (im.md §7)', () => {
  it('a right click opens the menu of ⋯ at the pointer; with words picked in the row, Copy takes those', async () => {
    const { root, user } = await mount();
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    const row = within(root).getByTestId('post-question');
    await user.click(within(row).getByTestId('act-more-question'));
    const fromButton = labels(await screen.findByRole('menu'));
    await user.keyboard('{Escape}');
    const words = within(row).getByText('Check the build');
    await user.pointer({ keys: '[MouseRight]', target: words });
    expect(labels(await screen.findByRole('menu'))).toEqual(fromButton);
    expect(fromButton).toContain('Edit');
    await user.click(screen.getByRole('menuitem', { name: 'Copy text' }));
    window.getSelection()!.setBaseAndExtent(words.firstChild!, 0, words.firstChild!, 5);
    fireEvent.contextMenu(words);
    await user.click(screen.getByRole('menuitem', { name: 'Copy text' }));
    expect(copied).toEqual(['Check the build', 'Check']);
  });

  it('keeps quick reactions, Add reaction, Reply in thread and ⋯ More on the bar', async () => {
    const { root } = await mount();
    const bar = within(root).getByTestId('acts-question');
    const names = within(bar).getAllByRole('button').map(button => button.getAttribute('aria-label'));
    expect(names.slice(0, 4)).toEqual(['React with 👍', 'React with 👎', 'React with ✅', 'React with 👀']);
    expect(names.slice(4)).toEqual(['Add reaction', 'Reply in thread', 'More actions']);
    const more = within(bar).getByTestId('act-more-question');
    expect(more).toHaveAttribute('aria-haspopup', 'menu');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    // Copy, Edit, Translate, Save, Forward and Delete live in the menu, not on the bar.
    for (const id of ['copy', 'edit', 'translate', 'save', 'forward', 'delete']) expect(screen.queryByTestId(`act-${id}-question`)).toBeNull();
  });

  it('toggles 👎 directly from the hover quick-reaction bar', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/reactions/')) {
        const present = (init?.method ?? 'GET') === 'PUT';
        return new Response(JSON.stringify({
          version: 1,
          entryId: 'question',
          revision: present ? 2 : 3,
          reactions: present ? [{ emoji: '👎', actorId: 'owner' }] : [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { root, user } = await mount();
    const quickDown = within(root).getByTestId('quick-question-👎');
    expect(quickDown).toHaveAttribute('aria-label', 'React with 👎');
    expect(quickDown).toHaveAttribute('aria-pressed', 'false');
    await user.click(quickDown);
    const chip = await within(root).findByTestId('chip-question-👎');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(quickDown).toHaveAttribute('aria-pressed', 'true');
    await user.click(quickDown);
    await waitFor(() => expect(within(root).queryByTestId('chip-question-👎')).toBeNull());
    expect(quickDown).toHaveAttribute('aria-pressed', 'false');
  });

  it('offers Edit and Delete… on your own message, Delete last after a separator', async () => {
    const { root, user } = await mount();
    await user.click(within(root).getByTestId('act-more-question'));
    const menu = screen.getByTestId('more-menu-question');
    expect(menu).toHaveAccessibleName('More actions');
    const items = labels(menu);
    // Translate is for others' messages; Forward needs a surface that serves it.
    expect(items).toEqual(['Copy text', 'Edit', 'Save for later', 'View Workers', 'Delete…']);
    const del = screen.getByTestId('act-delete-question');
    expect(del.previousElementSibling).toHaveAttribute('role', 'separator');
    expect(screen.getByTestId('act-save-question')).toHaveAttribute('role', 'menuitemcheckbox');
    expect(within(root).getByTestId('act-more-question')).toHaveAttribute('aria-expanded', 'true');
  });

  it('offers neither Edit nor Delete on a bot\'s message', async () => {
    const { root, user } = await mount();
    await user.click(within(root).getByTestId('act-more-public'));
    const menu = screen.getByTestId('more-menu-public');
    const items = labels(menu);
    expect(items[0]).toBe('Copy text');
    expect(items).not.toContain('Edit');
    expect(items).not.toContain('Delete…');
    expect(within(menu).queryByRole('separator')).toBeNull();
  });

  it('works from the keyboard: the first item is chosen, arrows move, Esc returns to ⋯', async () => {
    const { root, user } = await mount();
    const more = within(root).getByTestId('act-more-question');
    more.focus();
    await user.keyboard('{Enter}');
    const menu = screen.getByTestId('more-menu-question');
    const items = menuItems(menu);
    expect(chosenItem()).toBe(items[0]);
    await user.keyboard('{ArrowDown}');
    expect(chosenItem()).toBe(items[1]);
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(chosenItem()).toBe(items.at(-1));
    await user.keyboard('{Home}');
    expect(chosenItem()).toBe(items[0]);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('more-menu-question')).toBeNull();
    expect(more).toHaveFocus();
  });

  it('moves along the bar with ← / →', async () => {
    const { root, user } = await mount();
    const reply = within(root).getByTestId('act-reply-question');
    reply.focus();
    await user.keyboard('{ArrowRight}');
    expect(within(root).getByTestId('act-more-question')).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(within(root).getByTestId('quick-question-👍')).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(within(root).getByTestId('act-more-question')).toHaveFocus();
  });

  it('closes the menu on a click elsewhere, and runs an item once then closes', async () => {
    const { root, user } = await mount();
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(within(root).getByTestId('also-sent-public'));
    expect(screen.queryByTestId('more-menu-question')).toBeNull();
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-edit-question'));
    expect(screen.queryByTestId('more-menu-question')).toBeNull();
    const box = await within(root).findByTestId('edit-box-question-input');
    // A right click in it is for the text: the browser's own menu, not the message's.
    expect(fireEvent.contextMenu(box)).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

// The stylesheet contract behind "hovering never changes a row's height".
// The rendered check (every row's top and height, hovered and with the menu
// open, light and dark) is harness/check-im-hover-height.mjs.
describe('hovering an IM row never changes its height (CSS contract)', () => {
  const css = ['src/styles/message-row.css', '../chat-ui/styles/message-row.css'].map(sheet => readFileSync(sheet, 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selector, body]) => ({ selectors: selector!.trim().replace(/\s+/g, ' ').split(',').map(part => part.trim()), body: body! }));
  const bodyOf = (selector: string) => rules.filter(rule => rule.selectors.includes(selector)).map(rule => rule.body).join(';');

  it('positions the hover bar over the row, out of its flow', () => {
    expect(bodyOf('.cv-acts')).toMatch(/position:\s*absolute/);
    expect(bodyOf('.cv-saved-mark')).toMatch(/position:\s*absolute/);
  });

  // v0.8.5: a click in the row puts the focus there too. It showed the bar
  // until the next click somewhere else; the keyboard still has it. The steps
  // under an agent's answer belong to it, so they show the answer's.
  it('shows the bar under the pointer and for the keyboard, not because somebody clicked in the row', () => {
    const shows = rules.filter(rule => rule.selectors.some(part => /> \.cv-acts$/.test(part)) && /opacity:\s*1/.test(rule.body)).flatMap(rule => rule.selectors);
    expect(shows).toEqual(['.cv-msg:hover > .cv-acts', '.cv-msg:focus-visible > .cv-acts', '.cv-msg:has(:focus-visible) > .cv-acts',
      '.cv-msg:has(+ .cv-work[data-continued="true"]:hover) > .cv-acts', '.cv-acts[data-open="true"]']);
  });

  it('keeps a continuation row\'s gutter time in place at rest (hidden, not removed)', () => {
    expect(bodyOf('.cv-gut-time')).toMatch(/visibility:\s*hidden/);
    expect(bodyOf('.cv-gut-time')).not.toMatch(/display:\s*none/);
    expect(bodyOf('.cv-msg:hover .cv-gut-time')).toMatch(/^\s*visibility:\s*visible;?\s*$/);
  });

  it('changes only colours on a hovered row', () => {
    for (const selector of ['.cv-msg:hover', '.cv-msg[data-saved="true"]:hover']) {
      const props = bodyOf(selector).split(';').map(part => part.split(':')[0]!.trim()).filter(Boolean);
      expect(props).toEqual(['background']);
    }
  });
});

// v0.8.5: every pane of a conversation is the one right pane, with one least width.
describe('the right pane’s least width', () => {
  it.each([['in IM', true], ['without IM', false]])('is 300 for a thread %s', async (_name, im) => {
    await mount({ pane: { kind: 'thread', rootId: 'question' }, im });
    const grip = await screen.findByTestId('pane-resize-conversation-thread');
    expect(grip).toHaveAttribute('aria-valuemin', String(RIGHT_PANE_MIN));
    expect(RIGHT_PANE_MIN).toBe(300);
  });
});

describe('sidebar row actions (WS-5a seam)', () => {
  it('marks a conversation read through the reads route, top-level messages only', async () => {
    const scenes = fixtureRooms();
    const history = (scenes[0] as unknown as { history: { readThrough: number; deliveredThrough: number } }).history;
    history.readThrough = 0;
    const adapter = fixtureConversations(scenes as never);
    const store = new ConversationStore(adapter);
    await store.loadDirectory();
    await expect(markConversationRead(store, 'build')).resolves.toBe(true);
    const acks = adapter.writes.filter(write => write.op === 'ack');
    expect(acks).toHaveLength(1);
    expect(acks[0]!.input).toMatchObject({ channelId: 'build', rootId: null });
    expect((acks[0]!.input as { throughSeq: number }).throughSeq).toBeGreaterThan(0);
    // Nothing left to read: no second write.
    history.readThrough = history.deliveredThrough;
    await expect(markConversationRead(store, 'build')).resolves.toBe(false);
    expect(adapter.writes.filter(write => write.op === 'ack')).toHaveLength(1);
  });

  it('leaves a channel by removing the owner\'s membership, then reloads the directory', async () => {
    const adapter = fixtureConversations(fixtureRooms() as never);
    const store = new ConversationStore(adapter);
    await store.loadDirectory();
    const owner = store.entry('build')!.members.find(member => member.kind === 'owner')!;
    const fetch = vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    const reload = vi.spyOn(store, 'loadDirectory');
    await leaveConversation(store, 'build');
    expect(fetch).toHaveBeenCalledWith(`/api/im/conversations/build/members/${encodeURIComponent(owner.id)}`, expect.objectContaining({ method: 'DELETE' }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });
});
