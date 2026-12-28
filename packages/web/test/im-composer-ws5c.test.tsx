// v0.8.2 WS-5c (im.md §9–11, changes #5, #11, #12, #13; D-09): one IM
// composer for compose, thread and inline edit; sending and failed feedback
// in the timeline (Retry · Edit · Delete, no toast for the failure); pane
// toasts with Undo; the IM keys (Enter, Shift+Enter, ↑ edit last, Esc order,
// R / E on a focused row, ⌥↑ / ⌥↓, ⌥⇧↑ / ⌥⇧↓, ⌘⇧A); ImUnavailable on the
// shared empty state.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef } from 'react';
import { $createParagraphNode, $createTextNode, $getRoot, $selectAll, type LexicalEditor } from 'lexical';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { LocalImExtrasContext, type LocalImExtras } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras } from '../src/conversations/local-im-extras-mock.js';
import { clearScopeMemory, discardDraft, readDraft, scopeKey } from '../src/conversations/scope-memory.js';
import { clearOutbox } from '../src/im-composer/outbox.js';
import { __resetFeedback } from '../src/feedback.js';
import { IM_SHORTCUTS, moveInImSidebar, useImShortcuts } from '../src/controllers/use-app-shortcuts.js';
import { loadImSidebarView, saveImSidebarView } from '../src/conversations/section-collapse.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { ImUnavailable } from '../src/conversations/ImUnavailable.js';

/** How often the messages, or the replies, were drawn. */
const drawn = vi.hoisted(() => ({ rows: 0 }));
vi.mock('../src/conversations/ConversationMessages.js', async original => {
  const real = await original<typeof import('../src/conversations/ConversationMessages.js')>();
  return {
    ...real,
    TimelineRows: (props: Parameters<typeof real.TimelineRows>[0]) => { drawn.rows += 1; return real.TimelineRows(props); },
    ThreadRows: (props: Parameters<typeof real.ThreadRows>[0]) => { drawn.rows += 1; return real.ThreadRows(props); },
  };
});

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
afterEach(() => { clearScopeMemory(); clearOutbox(); __resetFeedback(); saveImSidebarView('all'); });

const surface: ImSurface = { profileOf: () => null };

async function mount(options: { extras?: LocalImExtras; pane?: RightPane; adapter?: FixtureConversations } = {}) {
  const adapter = options.adapter ?? fixtureConversations();
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], ['review', { id: 'review', name: 'Review' }]]);
  const onPane = vi.fn();
  const extras = options.extras ?? createMockLocalImExtras();
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <ConversationView store={store} channelId="build" bots={bots} pane={options.pane ?? null} onPane={onPane} onOpenWorker={() => undefined} im={surface} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  const root = await screen.findByTestId('conversation-build');
  await within(within(root).getByTestId('post-question')).findByText('Check the build');
  return { root, adapter, extras, onPane, user: userEvent.setup() };
}

const editorOf = (element: HTMLElement): LexicalEditor => (element as unknown as { __lexicalEditor: LexicalEditor }).__lexicalEditor;
function typeInto(element: HTMLElement, text: string) {
  act(() => {
    editorOf(element).update(() => {
      const root = $getRoot();
      root.clear();
      root.append($createParagraphNode().append($createTextNode(text)));
    }, { discrete: true });
  });
}
const sends = (adapter: FixtureConversations) => adapter.writes.filter(write => write.op === 'send').map(write => write.input as { text: string; clientKey: string });
/** The newest of your rows in the timeline (what ↑ edits). */
const lastOwnRow = (root: HTMLElement) => [...within(root).getByTestId('timeline').querySelectorAll<HTMLElement>('article.cv-msg[data-author="owner"]')].at(-1)!;

// jsdom has no layout: the chosen words stand somewhere in the window.
const rangeRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect');
beforeAll(() => { Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect(100, 300, 80, 20) }); });
afterAll(() => {
  if (rangeRect) Object.defineProperty(Range.prototype, 'getBoundingClientRect', rangeRect);
  else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
});

describe('the draft lives in the box (v0.8.5)', () => {
  it('a letter draws the box, not the messages around it', async () => {
    const { root } = await mount({ pane: { kind: 'thread', rootId: 'question' } });
    const thread = await within(root).findByTestId('thread-composer-input');
    await waitFor(() => expect(drawn.rows).toBeGreaterThan(1));
    drawn.rows = 0;
    typeInlineComposer(within(root).getByTestId('main-composer-input'), 'a message');
    typeInlineComposer(thread, 'a reply');
    expect([readDraft(scopeKey('build', null)).text, readDraft(scopeKey('build', 'question')).text]).toEqual(['a message', 'a reply']);
    expect(within(root).getByTestId('main-composer').querySelector('[type="submit"]')).toBeEnabled();
    expect(drawn.rows).toBe(0);
  });

  it('shows what is written to its draft from elsewhere: thrown away in the list of drafts', async () => {
    const { root } = await mount();
    const box = within(root).getByTestId('main-composer-input');
    typeInlineComposer(box, 'not so sure');
    act(() => discardDraft('build', null));
    expect(box).toHaveTextContent('');
    expect(within(root).getByTestId('main-composer').querySelector('[type="submit"]')).toBeDisabled();
  });
});

describe('one composer (im.md §9, D-09)', () => {
  it('lays out + · formatting · emoji · @ · translate on the left and Send on the right; Send is accent only with something to send', async () => {
    const { root } = await mount();
    const form = within(root).getByTestId('main-composer');
    expect(form).toHaveAttribute('data-mode', 'compose');
    const row = form.querySelector('.composer-bar')!;
    expect([...row.querySelectorAll<HTMLElement>('button')].map(node => node.dataset.testid ?? node.getAttribute('aria-label')))
      .toEqual(['main-composer-attach', 'main-composer-format', 'main-composer-emoji', 'main-composer-at', 'main-composer-translate', 'Send']);
    const send = within(form).getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    expect(send).not.toHaveAttribute('data-ready');
    typeInto(within(form).getByTestId('main-composer-input'), 'Ship it');
    await waitFor(() => expect(send).toHaveAttribute('data-ready', 'true'));
    expect(send).toBeEnabled();
  });

  it('shows the format bar for a selection, not as a permanent row', async () => {
    const { root } = await mount();
    const form = within(root).getByTestId('main-composer');
    const input = within(form).getByTestId('main-composer-input');
    typeInto(input, 'release notes');
    expect(screen.queryByRole('toolbar', { name: 'Format' })).toBeNull();
    input.focus();
    act(() => { editorOf(input).update(() => { $selectAll(); }, { discrete: true }); });
    expect(await screen.findByRole('toolbar', { name: 'Format' })).toHaveClass('is-float');
    // Aa stays off: the bar is there for the selection only.
    expect(within(form).getByTestId('main-composer-format')).toHaveAttribute('aria-pressed', 'false');
  });

  it('is the thread composer too (mode thread)', async () => {
    const { root } = await mount({ pane: { kind: 'thread', rootId: 'question' } });
    void root;
    const pane = await screen.findByTestId('thread-composer');
    expect(pane).toHaveAttribute('data-mode', 'thread');
  });

  it('edits in place with the same composer (mode edit): Enter is a new line, ⌘↵ saves, Esc cancels', async () => {
    const { root, extras, user } = await mount();
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-edit-question'));
    const box = await within(root).findByTestId('edit-box-question');
    expect(box).toHaveAttribute('data-mode', 'edit');
    expect(within(box).getByTestId('edit-box-question-hint')).toHaveTextContent('Esc to cancel · ⌘↵ to save');
    // No attach, mention or translate while editing.
    expect(within(box).queryByTestId('edit-box-question-attach')).toBeNull();
    const input = within(box).getByTestId('edit-box-question-input');
    typeInto(input, 'Check the build twice');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(extras.calls.filter(call => call.startsWith('edit:'))).toEqual([]);
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(within(root).getByTestId('post-question')).toHaveTextContent('Check the build twice'));
    expect(extras.calls).toContain('edit:build:question');
    expect(within(root).queryByTestId('edit-box-question')).toBeNull();
    // Esc cancels another edit without saving.
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-edit-question'));
    const again = await within(root).findByTestId('edit-box-question-input');
    typeInto(again, 'Never mind');
    fireEvent.keyDown(again, { key: 'Escape' });
    await waitFor(() => expect(within(root).queryByTestId('edit-box-question')).toBeNull());
    expect(within(root).getByTestId('post-question')).not.toHaveTextContent('Never mind');
  });

  it('has the caret in an edit from the start, and closed the focus is back where it was: the menu’s button, the row’s, the message box', async () => {
    const { root, user } = await mount();
    const editor = () => within(root).findByTestId('edit-box-question-input');
    const closed = () => waitFor(() => expect(within(root).queryByTestId('edit-box-question')).toBeNull());
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-edit-question'));
    await waitFor(async () => expect(await editor()).toHaveFocus());
    fireEvent.keyDown(await editor(), { key: 'Escape' });
    await closed();
    await waitFor(() => expect(within(root).getByTestId('act-more-question')).toHaveFocus());

    const reply = within(root).getByTestId('act-reply-question');
    act(() => reply.focus());
    fireEvent.keyDown(reply, { key: 'e' });
    await waitFor(async () => expect(await editor()).toHaveFocus());
    fireEvent.keyDown(await editor(), { key: 'Escape' });
    await closed();
    await waitFor(() => expect(reply).toHaveFocus());

    const box = within(root).getByTestId('main-composer-input');
    act(() => box.focus());
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    await waitFor(() => expect(document.activeElement?.closest('[data-mode="edit"]')).not.toBeNull());
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(box).toHaveFocus());
  });
});

describe('keyboard (im.md §11)', () => {
  it('Enter sends, Shift+Enter does not', async () => {
    const { root, adapter } = await mount();
    const input = within(root).getByTestId('main-composer-input');
    typeInto(input, 'Ship it');
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(sends(adapter)).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(sends(adapter).map(send => send.text)).toEqual(['Ship it']));
  });

  it('↑ in the empty composer edits your last message; not when there are words', async () => {
    const { root } = await mount();
    const input = within(root).getByTestId('main-composer-input');
    const last = lastOwnRow(root);
    const id = last.dataset.entryId!;
    typeInto(input, 'a draft');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(within(root).queryByTestId(`edit-box-${id}`)).toBeNull();
    typeInto(input, '');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(await within(root).findByTestId(`edit-box-${id}`)).toBeInTheDocument();
  });

  it('E on your focused row edits it; R on a focused post opens its thread; not on a bot’s row', async () => {
    const { root, onPane } = await mount();
    const reply = within(root).getByTestId('act-reply-question');
    reply.focus();
    fireEvent.keyDown(reply, { key: 'r' });
    expect(onPane).toHaveBeenCalledWith({ kind: 'thread', rootId: 'question' });
    fireEvent.keyDown(reply, { key: 'e' });
    expect(await within(root).findByTestId('edit-box-question')).toBeInTheDocument();
    const bot = [...root.querySelectorAll<HTMLElement>('article.cv-msg[data-author="bot"]')][0];
    if (bot) {
      const button = bot.querySelector<HTMLElement>('button')!;
      fireEvent.keyDown(button, { key: 'e' });
      expect(within(root).queryByTestId(`edit-box-${bot.dataset.entryId}`)).toBeNull();
    }
  });

  it('Esc order: cancel edit, then close the menu, then close the thread', async () => {
    const { root, onPane, user } = await mount({ pane: { kind: 'thread', rootId: 'question' } });
    await screen.findByTestId('thread-composer');
    const timeline = within(within(root).getByTestId('timeline'));
    await user.click(timeline.getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-edit-question'));
    const input = await timeline.findByTestId('edit-box-question-input');
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(timeline.queryByTestId('edit-box-question')).toBeNull());
    expect(onPane).not.toHaveBeenCalledWith(null);
    await user.click(timeline.getByTestId('act-more-question'));
    const menu = screen.getByTestId('more-menu-question');
    fireEvent.keyDown(menu.querySelector<HTMLElement>('[role^="menuitem"]')!, { key: 'Escape' });
    expect(screen.queryByTestId('more-menu-question')).toBeNull();
    expect(onPane).not.toHaveBeenCalledWith(null);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onPane).toHaveBeenCalledWith(null);
  });

  it('lists the IM keys for Settings › Shortcuts under Conversations', () => {
    expect(IM_SHORTCUTS.map(item => item.combo)).toEqual(['up', 'escape', 'alt+up', 'alt+down', 'alt+shift+up', 'alt+shift+down', 'mod+shift+a', 'r', 'e', 'mod+f']);
    expect(new Set(IM_SHORTCUTS.map(item => item.group))).toEqual(new Set(['im.keys.group']));
  });
});

function Sidebar({ onOpen }: { onOpen: (id: string) => void }) {
  const ref = useRef<HTMLElement>(null);
  useImShortcuts({ enabled: true, sidebar: ref });
  const rows = [['build', false, true], ['release', true, false], ['design', false, false], ['inbox', true, false]] as const;
  return (
    <nav ref={ref}>
      <button type="button" className="side-row" data-opens="tab">Threads</button>
      <section className="side-sec">
        {rows.map(([id, unread, active]) => (
          <button key={id} type="button" className="side-row" data-opens="tab" data-testid={id} aria-current={active ? 'page' : undefined}
                  data-unread={unread ? 'true' : undefined} onClick={() => onOpen(id)}>{id}</button>
        ))}
      </section>
    </nav>
  );
}

describe('IM sidebar keys (im.md §11)', () => {
  it('⌥↓ / ⌥↑ move to the next / previous conversation; ⌥⇧↓ / ⌥⇧↑ to the next / previous unread one', () => {
    const onOpen = vi.fn();
    render(<Sidebar onOpen={onOpen} />);
    fireEvent.keyDown(document.body, { key: 'ArrowDown', altKey: true });
    expect(onOpen).toHaveBeenLastCalledWith('release');
    fireEvent.keyDown(document.body, { key: 'ArrowUp', altKey: true });
    // build is the first conversation: nothing above it.
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'ArrowUp', altKey: true, shiftKey: true });
    expect(onOpen).toHaveBeenLastCalledWith('inbox');
    fireEvent.keyDown(document.body, { key: 'ArrowDown', altKey: true, shiftKey: true });
    expect(onOpen).toHaveBeenLastCalledWith('release');
  });

  it('⌘⇧A toggles the Unreads view', () => {
    render(<Sidebar onOpen={() => undefined} />);
    expect(loadImSidebarView()).toBe('all');
    fireEvent.keyDown(document.body, { key: 'A', metaKey: true, shiftKey: true });
    expect(loadImSidebarView()).toBe('unreads');
    fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true, shiftKey: true });
    expect(loadImSidebarView()).toBe('all');
  });

  it('skips the utilities and does nothing without conversations', () => {
    const nav = document.createElement('nav');
    expect(moveInImSidebar(nav, 1, false)).toBe(false);
  });
});

describe('sending and failed feedback (im.md §10)', () => {
  it('shows the send at once at 60 % with a clock, and drops it when the Host takes it', async () => {
    const adapter = fixtureConversations();
    let release!: () => void;
    const send = adapter.send.bind(adapter);
    adapter.send = async input => { await new Promise<void>(done => { release = done; }); return send(input); };
    const { root } = await mount({ adapter });
    const input = within(root).getByTestId('main-composer-input');
    typeInto(input, 'Post the notes in #release');
    fireEvent.keyDown(input, { key: 'Enter' });
    const outbox = await within(root).findByTestId('outbox');
    const row = outbox.querySelector<HTMLElement>('[data-outbox="sending"]')!;
    expect(row).toHaveTextContent('Post the notes in #release');
    expect(within(row).getByRole('img', { name: 'Sending' })).toBeInTheDocument();
    await waitFor(() => expect(input).toHaveTextContent(''));
    await act(async () => { release(); });
    await waitFor(() => expect(within(root).queryByTestId('outbox')).toBeNull());
    expect(sends(adapter).map(item => item.text)).toEqual(['Post the notes in #release']);
  });

  it('a failed send stays in the timeline with Not sent: Retry resends with the same key; no toast; the composer stays empty', async () => {
    const adapter = fixtureConversations();
    const send = adapter.send.bind(adapter);
    const keys: string[] = [];
    let failures = 2;
    adapter.send = async input => { keys.push(input.clientKey); if (failures-- > 0) throw new Error('Host unavailable'); return send(input); };
    const { root, user } = await mount({ adapter });
    const input = within(root).getByTestId('main-composer-input');
    typeInto(input, 'Ship it');
    fireEvent.keyDown(input, { key: 'Enter' });
    const failed = await within(root).findByText('Not sent');
    const row = failed.closest<HTMLElement>('article')!;
    expect(row).toHaveAttribute('data-outbox', 'failed');
    expect(row).toHaveTextContent('Ship it');
    expect(within(row).getByRole('alert')).toHaveAttribute('data-tip', 'Host unavailable');
    expect(input).toHaveTextContent('');
    expect(readDraft(scopeKey('build', null)).text).toBe('');
    expect(within(root).queryByTestId('im-toast')).toBeNull();
    expect(within(root).queryByTestId('main-retry')).toBeNull();
    const id = row.dataset.testid!.replace('outbox-', '');
    await user.click(within(row).getByTestId(`outbox-retry-${id}`));
    await within(root).findByTestId(`outbox-failed-${id}`);
    await user.click(within(root).getByTestId(`outbox-retry-${id}`));
    await waitFor(() => expect(within(root).queryByTestId('outbox')).toBeNull());
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(sends(adapter)).toHaveLength(1);
  });

  it('Edit puts a failed send back into the composer; Delete removes it with an Undo toast', async () => {
    const adapter = fixtureConversations();
    adapter.send = async () => { throw new Error('offline'); };
    const { root, user } = await mount({ adapter });
    const input = within(root).getByTestId('main-composer-input');
    typeInto(input, 'First');
    fireEvent.keyDown(input, { key: 'Enter' });
    await within(root).findByText('Not sent');
    let row = within(root).getByTestId('outbox').querySelector<HTMLElement>('article')!;
    let id = row.dataset.testid!.replace('outbox-', '');
    await user.click(within(row).getByTestId(`outbox-edit-${id}`));
    expect(within(root).queryByTestId('outbox')).toBeNull();
    // The caret goes with the words.
    expect(within(root).getByTestId('main-composer-input')).toHaveFocus();
    await waitFor(() => expect(input).toHaveTextContent('First'));
    fireEvent.keyDown(input, { key: 'Enter' });
    await within(root).findByText('Not sent');
    row = within(root).getByTestId('outbox').querySelector<HTMLElement>('article')!;
    id = row.dataset.testid!.replace('outbox-', '');
    await user.click(within(row).getByTestId(`outbox-delete-${id}`));
    expect(within(root).queryByTestId('outbox')).toBeNull();
    const toast = within(root).getByTestId('im-toast');
    expect(toast).toHaveTextContent('Message deleted');
    await user.click(within(toast).getByTestId('im-toast-undo'));
    expect(within(root).getByTestId('outbox')).toHaveTextContent('First');
    expect(within(root).queryByTestId('im-toast')).toBeNull();
  });

  it('a failed thread reply stays in the thread with Retry', async () => {
    const adapter = fixtureConversations();
    const send = adapter.send.bind(adapter);
    let failures = 1;
    adapter.send = async input => { if (failures-- > 0) throw new Error('offline'); return send(input); };
    await mount({ adapter, pane: { kind: 'thread', rootId: 'question' } });
    const composer = await screen.findByTestId('thread-composer');
    const input = within(composer).getByTestId('thread-composer-input');
    typeInto(input, 'Also on Windows');
    fireEvent.keyDown(input, { key: 'Enter' });
    const outbox = await screen.findByTestId('thread-outbox');
    expect(outbox).toHaveTextContent('Not sent');
    fireEvent.click(outbox.querySelector<HTMLElement>('[data-testid^="thread-outbox-retry-"]')!);
    await waitFor(() => expect(screen.queryByTestId('thread-outbox')).toBeNull());
    expect(sends(adapter).map(item => item.text)).toEqual(['Also on Windows']);
  });
});

describe('toasts (change #11)', () => {
  it('Save for later shows "Saved for later" with Undo', async () => {
    const { root, user } = await mount();
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-save-question'));
    const toast = await within(root).findByTestId('im-toast');
    expect(toast).toHaveTextContent('Saved for later');
    await waitFor(() => expect(within(root).getByTestId('post-question')).toHaveAttribute('data-saved', 'true'));
    await user.click(within(toast).getByTestId('im-toast-undo'));
    await waitFor(() => expect(within(root).getByTestId('post-question')).not.toHaveAttribute('data-saved'));
  });
});

describe('IM unavailable (change #13)', () => {
  it('uses the shared empty state with one action', async () => {
    const onOpenBots = vi.fn();
    render(<LocaleProvider><ImUnavailable state="unavailable" onOpenBots={onOpenBots} /></LocaleProvider>);
    const empty = screen.getByTestId('im-unavailable');
    expect(empty).toHaveClass('ui-empty');
    expect(empty).toHaveAttribute('data-kind', 'unavailable');
    expect(within(empty).getByRole('heading')).toHaveTextContent('IM isn’t available on this Host');
    await userEvent.setup().click(within(empty).getByTestId('im-unavailable-open-bots'));
    expect(onOpenBots).toHaveBeenCalled();
  });
});
