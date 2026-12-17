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
import { LocalImExtrasContext, type LocalImExtras } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras, fixtureLater } from '../src/conversations/local-im-extras-mock.js';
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

async function tab(kind: 'later' | 'drafts', extras: LocalImExtras) {
  const store = new ConversationStore(fixtureConversations());
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  const onOpenAt = vi.fn();
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        {kind === 'later' ? <HostLaterTab runtime={runtime} bots={[inbox]} onOpenAt={onOpenAt} /> : <HostDraftsTab runtime={runtime} bots={[inbox]} onOpenAt={onOpenAt} />}
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  return { onOpenAt, user: userEvent.setup(), view: await screen.findByTestId(`im-${kind}`), runtime };
}

describe('Save for later (M4.2)', () => {
  it('saves from the hover bar and marks the message; the bookmark takes it back', async () => {
    const extras = createMockLocalImExtras();
    const { root, user } = await conversation(extras);
    await user.click(within(root).getByTestId('act-save-question'));
    expect(await within(root).findByTestId('saved-question')).toHaveTextContent('Saved for later');
    expect(within(root).getByTestId('act-save-question')).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(root).getByTestId('act-save-question'));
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
    expect(screen.getByTestId('channel:inbox-dm:draft')).toBeInTheDocument();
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
    await user.click(within(root).getByTestId('act-forward-question'));
    const dialog = await screen.findByTestId('forward-dialog');
    const backdrop = dialog.parentElement;
    expect(backdrop).toHaveClass('cv-modal-back');
    expect(backdrop?.parentElement).toBe(document.body);
    expect(root).not.toContainElement(dialog);

    const conversationCss = readFileSync('src/styles/conversations.css', 'utf8');
    const shellCss = readFileSync('src/styles/ide-shell.css', 'utf8');
    const modalZ = Number(/\.cv-modal-back\s*\{[^}]*z-index:\s*(\d+)/.exec(conversationCss)?.[1]);
    const previewZ = Number(/\.rpanel\s*\{[^}]*z-index:\s*(\d+)/.exec(shellCss)?.[1]);
    expect(modalZ).toBeGreaterThan(previewZ);

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('forward-dialog')).toBeNull();
    await user.click(within(root).getByTestId('act-forward-question'));
    const reopened = await screen.findByTestId('forward-dialog');
    await user.click(reopened.parentElement!);
    expect(screen.queryByTestId('forward-dialog')).toBeNull();
  });

  it('forwards one message into a thread with a note that @mentions a bot there', async () => {
    const extras = createMockLocalImExtras();
    const forward = vi.spyOn(extras, 'forward');
    const { root, user } = await conversation(extras);
    await user.click(within(root).getByTestId('act-forward-question'));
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

  it('switches to Select messages, merges two and forwards them as one card into a DM', async () => {
    const extras = createMockLocalImExtras();
    const { root, user } = await conversation(extras);
    await user.click(within(root).getByTestId('act-forward-question'));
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
    expect(within(root).queryByTestId('act-save-question')).toBeNull();
    expect(within(root).queryByTestId('act-forward-question')).toBeNull();
  });
});
