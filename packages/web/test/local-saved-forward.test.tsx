// 0.8 saved messages, drafts and merged forward on local IM (lane B, S07;
// PRD §4.2, §4.8; M4.1–M4.3, M1.3, M1.5). Later jumps to the exact message
// (its thread and entry — Later.tsx:55 passed only the conversation); Done
// moves an item to the collapsed Completed group; Drafts lists every root's
// unsent words with Resume and Discard; Forward offers DMs, channels and
// threads, a preview, a note with @ for the target's bots, and Select
// messages (up to 50) for one merged forward. Persistence and delivery are
// the Host's (M4.H): local IM extras `later` / `forward`, mocked here.
import { readFileSync } from 'node:fs';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface } from '../src/conversations/ConversationView.js';
import type { ForwardTarget } from '../src/conversations/ForwardDialog.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationsSidebar, HostDraftsTab, HostLaterTab } from '../src/conversations/HostConversations.js';
import { LocalImExtrasContext, type LaterItem, type LocalImExtras } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras, fixtureLater } from '../src/conversations/local-im-extras-mock.js';
import { LATER_COLLAPSE_HEIGHT, LaterView } from '../src/conversations/SavedViews.js';
import { laterState } from '../src/conversations/later-model.js';
import { clearScopeMemory, scopeKey, writeDraft } from '../src/conversations/scope-memory.js';
import { NO_PARTS } from '../src/im-composer/model.js';
import type { BotView } from '../src/bots/bots-client.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

const TARGETS: ForwardTarget[] = [
  { key: 'inbox-dm', kind: 'dm', channelId: 'inbox-dm', rootId: null, title: 'Inbox', bots: [{ id: 'inbox', name: 'Inbox' }] },
  { key: 'build', kind: 'group', channelId: 'build', rootId: null, title: 'Build', bots: [{ id: 'inbox', name: 'Inbox' }, { id: 'review', name: 'Review' }] },
  { key: 'build:question', kind: 'thread', channelId: 'build', rootId: 'question', title: 'Check the build', sub: '#Build',
    bots: [{ id: 'inbox', name: 'Inbox' }, { id: 'review', name: 'Review' }] },
];
const surface: ImSurface = { profileOf: () => null, forwardTargets: () => TARGETS };
const draft = (text: string) => ({ text, also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
const inbox = { id: 'inbox', name: 'Inbox', icon: null, color: null, sessionId: null, pausedAt: null, deletedAt: null, activity: 'idle',
  activeWorkers: 0, openAsks: 0, instructions: '' } as unknown as BotView;

async function conversation(extras: LocalImExtras, channelId = 'build') {
  const store = new ConversationStore(fixtureConversations());
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], ['review', { id: 'review', name: 'Review' }]]);
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <ConversationView store={store} channelId={channelId} bots={bots} pane={null} onPane={() => undefined} onOpenWorker={() => undefined} im={surface} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  const root = await screen.findByTestId(`conversation-${channelId}`);
  await within(root).findAllByTestId(/^post-/);
  return { root, user: userEvent.setup() };
}

async function tab(kind: 'later' | 'drafts', extras: LocalImExtras, bots: readonly BotView[] = [inbox]) {
  const store = new ConversationStore(fixtureConversations());
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  const onOpenAt = vi.fn();
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        {kind === 'later' ? <HostLaterTab runtime={runtime} bots={bots} onOpenAt={onOpenAt} /> : <HostDraftsTab runtime={runtime} bots={bots} onOpenAt={onOpenAt} />}
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  return { onOpenAt, user: userEvent.setup(), view: await screen.findByTestId(`im-${kind}`), runtime };
}

describe('Save for later (M4.2)', () => {
  it('saves from the hover bar and marks the message; the bookmark takes it back', async () => {
    const extras = createMockLocalImExtras();
    const { root, user } = await conversation(extras);
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-save-question'));
    expect(await within(root).findByTestId('saved-question')).toHaveTextContent('Saved for later');
    // v0.8.2 WS-5b: Save is a checkable item in the More menu (aria-checked, not aria-pressed).
    await user.click(within(root).getByTestId('act-more-question'));
    expect(screen.getByTestId('act-save-question')).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByTestId('act-save-question'));
    await waitFor(() => expect(within(root).queryByTestId('saved-question')).toBeNull());
    expect(extras.calls).toEqual(expect.arrayContaining(['saveLater:build:question', 'removeLater:later-build-question']));
  });

  it('opens a saved thread reply at its exact entry, and Done moves it under the collapsed Completed', async () => {
    const { view, onOpenAt, user } = await tab('later', createMockLocalImExtras({ later: fixtureLater() }));
    const reply = await within(view).findByTestId('later-item-later-build-public');
    expect(reply).toHaveTextContent('Thread in #Build');
    await user.click(within(reply).getByTestId('later-open-later-build-public'));
    expect(onOpenAt).toHaveBeenCalledWith('build', { rootId: 'question', entryId: 'public' });
    await user.click(within(view).getByTestId('later-open-later-build-question'));
    expect(onOpenAt).toHaveBeenLastCalledWith('build', { rootId: null, entryId: 'question' });
    // Completed stays collapsed at the bottom.
    const completed = within(view).getByTestId('later-completed');
    expect(completed).toHaveAttribute('aria-expanded', 'false');
    expect(within(view).queryByTestId('later-item-later-inbox-done')).toBeNull();
    await user.click(within(reply).getByTestId('later-done-later-build-public'));
    await waitFor(() => expect(within(view).getByTestId('later-completed')).toHaveTextContent('2'));
    await user.click(within(view).getByTestId('later-completed'));
    expect(within(view).getByTestId('later-item-later-build-public')).toHaveAttribute('data-done', 'true');
  });

  it('says why when the Host keeps no saved messages', async () => {
    const { view } = await tab('later', createMockLocalImExtras({ without: ['later'] }));
    expect(within(view).getByTestId('im-later-gated')).toBeInTheDocument();
  });

  it('renders Markdown bodies and strips Markdown from thread root quotes', async () => {
    const item: LaterItem = {
      id: 'md-1',
      channelId: 'build',
      rootId: 'question',
      entryId: 'e-md',
      author: { kind: 'bot', id: 'review', name: 'Review' },
      text: [
        '### Release summary',
        'First line **bold** and `inline`',
        'Second line',
        '',
        '| Service | Status |',
        '| --- | --- |',
        '| web | green |',
      ].join('\n'),
      at: Date.parse('2026-12-01T10:00:00.000Z'),
      savedAt: Date.parse('2026-12-01T10:05:00.000Z'),
      done: false,
    };
    const extras = createMockLocalImExtras({ later: [item] });
    const state = laterState(extras);
    await state.load();
    const store = new ConversationStore(fixtureConversations());
    await store.loadDirectory();
    render(
      <LocaleProvider>
        <LaterView
          later={state}
          directory={store.getSnapshot().directory}
          bots={new Map([['inbox', { id: 'inbox', name: 'Inbox' }]])}
          onOpenAt={() => undefined}
          rootText={() => '### **Check** the [build](https://example.com) `status`'}
        />
      </LocaleProvider>,
    );
    const card = await screen.findByTestId('later-item-md-1');
    const body = within(card).getByTestId('later-body-md-1');
    expect(body).toHaveClass('cv-bd', 'msg-text', 'md');
    expect(body.querySelector('h3')).toHaveTextContent('Release summary');
    expect(body.querySelector('strong')).toHaveTextContent('bold');
    expect(body.querySelector('code')).toHaveTextContent('inline');
    expect(body.querySelector('br')).not.toBeNull();
    expect(body.querySelector('.md-table-scroll table')).not.toBeNull();
    expect(body.querySelector('th')).toHaveTextContent('Service');
    expect(body.querySelector('td')).toHaveTextContent('web');
    expect(body.textContent).not.toContain('###');
    expect(body.textContent).not.toContain('**bold**');
    expect(body.textContent).not.toContain('| --- |');
    expect(card.querySelector('.cv-li-src')).toHaveTextContent('Check the build status');
    expect(card.querySelector('.cv-li-src')?.textContent).not.toContain('**');
    expect(card.querySelector('.cv-li-src')?.textContent).not.toContain('###');
  });

  it('resolves bot_<uuid> sender names from bots and directory members and hides unknown raw IDs', async () => {
    const rawKnown = 'bot_73c305f2-4a63-4b86-92b2-2809867c6b25';
    const rawUnknown = 'bot_11111111-2222-3333-4444-555555555555';
    const routerBot = {
      ...inbox,
      id: '73c305f2-4a63-4b86-92b2-2809867c6b25',
      name: 'Router Manager',
    } as unknown as BotView;
    const items: LaterItem[] = [
      {
        id: 'from-bots',
        channelId: 'inbox-dm',
        rootId: 'r1',
        entryId: 'e1',
        author: { kind: 'bot', id: rawKnown, name: rawKnown },
        text: 'Resolved from bot list',
        at: 1000,
        savedAt: 4000,
        done: false,
      },
      {
        id: 'from-directory',
        channelId: 'inbox-dm',
        rootId: null,
        entryId: 'e2',
        author: { kind: 'bot', id: 'review', name: 'review' },
        text: 'Resolved from another channel in directory',
        at: 1000,
        savedAt: 3000,
        done: false,
      },
      {
        id: 'owner-msg',
        channelId: 'build',
        rootId: null,
        entryId: 'e3',
        author: { kind: 'owner', id: 'mem_local_owner', name: 'mem_local_owner' },
        text: 'My own message',
        at: 1000,
        savedAt: 2000,
        done: false,
      },
      {
        id: 'unknown-bot',
        channelId: 'build',
        rootId: null,
        entryId: 'e4',
        author: { kind: 'bot', id: rawUnknown, name: rawUnknown },
        text: 'Orphan bot message',
        at: 1000,
        savedAt: 1000,
        done: false,
      },
    ];
    const { view } = await tab('later', createMockLocalImExtras({ later: items }), [inbox, routerBot]);
    expect(within(await within(view).findByTestId('later-item-from-bots')).getByText('Router Manager')).toBeInTheDocument();
    expect(within(view).getByTestId('later-item-from-bots').textContent).not.toContain(rawKnown);
    expect(within(within(view).getByTestId('later-item-from-directory')).getByText('Review')).toBeInTheDocument();
    expect(within(within(view).getByTestId('later-item-owner-msg')).getByText('You')).toBeInTheDocument();
    expect(within(within(view).getByTestId('later-item-unknown-bot')).getByText('A bot')).toBeInTheDocument();
    expect(within(view).getByTestId('later-item-unknown-bot').textContent).not.toContain(rawUnknown);
  });

  it('collapses overflowing saved messages behind Show more / Show less and hides the toggle for short ones', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'later-body-tall') return LATER_COLLAPSE_HEIGHT + 180;
      if (this.dataset.testid === 'later-body-short') return LATER_COLLAPSE_HEIGHT - 80;
      return 0;
    });
    try {
      const items: LaterItem[] = [
        { id: 'tall', channelId: 'build', rootId: null, entryId: 'e-tall', author: { kind: 'bot', id: 'review', name: 'Review' }, text: 'Long body', at: 1000, savedAt: 2000, done: false },
        { id: 'short', channelId: 'build', rootId: null, entryId: 'e-short', author: { kind: 'bot', id: 'review', name: 'Review' }, text: 'Short body', at: 1000, savedAt: 1000, done: false },
      ];
      const { view, user } = await tab('later', createMockLocalImExtras({ later: items }));
      const tallBody = await within(view).findByTestId('later-body-tall');
      const shortBody = within(view).getByTestId('later-body-short');
      const toggle = within(view).getByTestId('later-toggle-tall');

      expect(tallBody).toHaveAttribute('data-collapsed', 'true');
      expect(toggle).toHaveTextContent('Show more');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveAttribute('aria-controls', tallBody.id);
      expect(shortBody).not.toHaveAttribute('data-collapsed');
      expect(within(view).queryByTestId('later-toggle-short')).toBeNull();

      await user.click(toggle);
      expect(tallBody).not.toHaveAttribute('data-collapsed');
      expect(toggle).toHaveTextContent('Show less');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');

      await user.click(toggle);
      expect(tallBody).toHaveAttribute('data-collapsed', 'true');
      expect(toggle).toHaveTextContent('Show more');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Drafts (M4.3, M1.3)', () => {
  it('lists each root’s draft; Resume opens the conversation or thread; Discard throws it away', async () => {
    writeDraft(scopeKey('build', null), draft('Pin the runner?'));
    writeDraft(scopeKey('build', 'question'), draft('Also mention the rollback.'));
    const { view, onOpenAt, user } = await tab('drafts', createMockLocalImExtras());
    const thread = within(view).getByTestId('draft-build:question');
    expect(thread).toHaveTextContent('Thread in #Build');
    expect(thread).toHaveTextContent('Also mention the rollback.');
    await user.click(within(thread).getByTestId('draft-resume-build:question'));
    expect(onOpenAt).toHaveBeenCalledWith('build', { rootId: 'question', entryId: null });
    await user.click(within(view).getByTestId('draft-discard-build:'));
    await waitFor(() => expect(within(view).queryByTestId('draft-build:')).toBeNull());
    expect(within(view).getByTestId('draft-build:question')).toBeInTheDocument();
  });

  it('counts drafts and open saved items on the sidebar rows; Later is absent without the Host', async () => {
    writeDraft(scopeKey('inbox-dm', null), draft('Summarise the emails'));
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const runtime = createRuntime(store, null);
    const actions = { openChannel: vi.fn(), openThreads: vi.fn(), openHome: vi.fn(), openLater: vi.fn(), openDrafts: vi.fn() };
    const view = render(
      <LocaleProvider>
        <LocalImExtrasContext.Provider value={createMockLocalImExtras({ later: fixtureLater() })}>
          <HostConversationsSidebar runtime={runtime} bots={[inbox]} activeKey={null} actions={actions} />
        </LocalImExtrasContext.Provider>
      </LocaleProvider>,
    );
    expect(await screen.findByTestId('im-later-count')).toHaveTextContent('2');
    expect(screen.getByTestId('im-drafts-count')).toHaveTextContent('1');
    // v0.8.2 im.md change #6: the unread count outranks the pencil; the
    // draft stays on the row as data-draft.
    expect(screen.getByTestId('channel:inbox-dm')).toHaveAttribute('data-draft', 'true');
    view.unmount();
    render(
      <LocaleProvider>
        <LocalImExtrasContext.Provider value={createMockLocalImExtras({ without: ['later'] })}>
          <HostConversationsSidebar runtime={runtime} bots={[inbox]} activeKey={null} actions={actions} />
        </LocalImExtrasContext.Provider>
      </LocaleProvider>,
    );
    expect(await screen.findByTestId('im-drafts-entry')).toBeInTheDocument();
    expect(screen.queryByTestId('im-later-entry')).toBeNull();
  });
});

describe('Forward and merged forward (M4.1)', () => {
  it('portals above the file preview and closes with Escape or the backdrop', async () => {
    const { root, user } = await conversation(createMockLocalImExtras());
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-forward-question'));
    const dialog = await screen.findByTestId('forward-dialog');
    expect(dialog.closest('.ui-scrim')!.parentElement).toBe(document.body);
    expect(root).not.toContainElement(dialog);

    const modalZ = Number(/--layer-over:\s*(\d+)/.exec(readFileSync('src/styles/sizes.css', 'utf8'))?.[1]);
    // Panel 2 makes no layer of its own; the sidebar does.
    const shellCss = readFileSync('src/styles/ide-shell.css', 'utf8');
    const layer = (part: string) => Number(new RegExp(`\\.${part}\\s*\\{[^}]*z-index:\\s*(\\d+)`).exec(shellCss)?.[1] ?? 0);
    expect([layer('rpanel'), modalZ > layer('ide-sidebar')]).toEqual([0, true]);

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('forward-dialog')).toBeNull();
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-forward-question'));
    const reopened = await screen.findByTestId('forward-dialog');
    await user.click(reopened.closest('.ui-scrim')!);
    expect(screen.queryByTestId('forward-dialog')).toBeNull();
  });

  it('forwards one message into a thread with a note that @mentions a bot there', async () => {
    const extras = createMockLocalImExtras();
    const forward = vi.spyOn(extras, 'forward');
    const { root, user } = await conversation(extras);
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-forward-question'));
    const dialog = await screen.findByTestId('forward-dialog');
    expect(within(dialog).getByTestId('forward-preview')).toHaveTextContent('#Build1 message');
    await user.type(within(dialog).getByTestId('forward-search'), 'check');
    expect(within(dialog).queryByTestId('forward-target-inbox-dm')).toBeNull();
    await user.click(within(dialog).getByTestId('forward-target-build:question'));
    await user.type(within(dialog).getByTestId('forward-note'), 'Please fold this in @Re');
    await user.click(within(dialog).getByTestId('forward-mention-review'));
    await user.click(within(dialog).getByTestId('forward-send'));
    await waitFor(() => expect(forward).toHaveBeenCalled());
    expect(forward.mock.calls[0]![0]).toMatchObject({
      target: { channelId: 'build', rootId: 'question' }, note: 'Please fold this in @Review', mentionedBotIds: ['review'],
      source: { channelId: 'build', title: 'Build', kind: 'group' }, messages: [{ entryId: 'question', text: 'Check the build' }],
    });
    expect(await within(root).findByTestId('forward-sent')).toHaveTextContent('Forwarded to Check the build.');
  });

  it('works with the keyboard alone: Enter in the search takes the first hit, ⌘Enter in the note sends', async () => {
    const extras = createMockLocalImExtras();
    const forward = vi.spyOn(extras, 'forward');
    const { root, user } = await conversation(extras);
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-forward-question'));
    const dialog = await screen.findByTestId('forward-dialog');
    expect(within(dialog).getByTestId('forward-search')).toHaveFocus();
    await user.keyboard('check{Enter}');
    expect(within(dialog).getByTestId('forward-target-build:question')).toHaveAttribute('aria-pressed', 'true');
    expect(forward).not.toHaveBeenCalled();
    await waitFor(() => expect(within(dialog).getByTestId('forward-note')).toHaveFocus());
    await user.keyboard('See this{Meta>}{Enter}{/Meta}');
    await waitFor(() => expect(forward).toHaveBeenCalledTimes(1));
    expect(forward.mock.calls[0]![0]).toMatchObject({ target: { channelId: 'build', rootId: 'question' }, note: 'See this' });
  });

  it('switches to Select messages, merges two and forwards them as one card into a DM', async () => {
    const extras = createMockLocalImExtras();
    const { root, user } = await conversation(extras);
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-forward-question'));
    await user.click(within(await screen.findByTestId('forward-dialog')).getByTestId('forward-select-multiple'));
    const bar = await within(root).findByTestId('forward-selbar');
    expect(bar).toHaveTextContent('1 selected');
    expect(within(root).queryByTestId('main-composer')).toBeNull();
    await user.click(within(root).getByTestId('select-public'));
    expect(bar).toHaveTextContent('2 selected');
    await user.click(within(bar).getByTestId('forward-merge'));
    const dialog = await screen.findByTestId('forward-dialog');
    expect(within(dialog).getByTestId('forward-preview')).toHaveTextContent('2 messages');
    expect(within(dialog).getByTestId('forward-preview')).toHaveTextContent('You, Review');
    await user.click(within(dialog).getByTestId('forward-target-inbox-dm'));
    await user.click(within(dialog).getByTestId('forward-send'));
    await waitFor(() => expect(extras.calls).toContain('forward:inbox-dm::2'));
    expect(within(root).queryByTestId('forward-selbar')).toBeNull();
    expect(within(root).getByTestId('main-composer')).toBeInTheDocument();
  });

  it('shows a received merged forward as one card with the note on top', async () => {
    const extras = createMockLocalImExtras({ forwards: [{ id: 'f1', at: 1, target: { channelId: 'inbox-dm', rootId: null }, note: '@Inbox please use these',
      mentionedBotIds: ['inbox'], source: { channelId: 'build', title: 'Build', kind: 'group' },
      messages: [{ entryId: 'question', author: { kind: 'owner', id: 'owner', name: 'You' }, at: 1, text: 'Check the build' },
        { entryId: 'public', author: { kind: 'bot', id: 'review', name: 'Review' }, at: 2, text: 'Reviewed.' }] }] });
    const { root } = await conversation(extras, 'inbox-dm');
    const card = await within(root).findByTestId('forwarded-f1');
    expect(card).toHaveTextContent('@Inbox please use these');
    expect(card).toHaveTextContent('Forwarded fromBuild· 2 messages');
    expect(card).not.toHaveTextContent('#Build');
    expect(card).toHaveTextContent('Reviewed.');
  });

  it('has no Save or Forward while the Host serves neither', async () => {
    const { root } = await conversation(createMockLocalImExtras({ without: ['later', 'forward'] }));
    expect(within(root).getByTestId('acts-question')).toBeInTheDocument();
    expect(screen.queryByTestId('act-save-question')).toBeNull();
    expect(screen.queryByTestId('act-forward-question')).toBeNull();
  });
});
