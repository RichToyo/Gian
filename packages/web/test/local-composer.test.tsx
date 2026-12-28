// 0.8 local rich composer and message actions (lane B, S05; PRD §4.6, §4.9;
// M1.5, M1.7, M1.10–11, M3.2): the IM conversation's composer is the
// Lexical WYSIWYG box bound to the scope draft (Enter sends, Shift+Enter
// adds a line or list item), with Aa formatting, emoji, @, and region
// capture after Attach (gated on M1.H3, mocked); the hover bar has quick
// reactions, the picker, Reply in thread, Copy and the owner's Edit (gated
// on M1.H2, mocked) with "(edited)" and the remote-bots hint (I5).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from 'lexical';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { LocalImExtrasContext, type LocalImExtras } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras } from '../src/conversations/local-im-extras-mock.js';
import { clearScopeMemory, scopeKey, writeDraft } from '../src/conversations/scope-memory.js';
import { NO_PARTS } from '../src/im-composer/model.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
afterEach(() => clearScopeMemory());

const surface: ImSurface = { profileOf: () => null };

async function mount(extras: LocalImExtras, options: { remoteReview?: boolean; im?: boolean } = {}) {
  const scenes = fixtureRooms();
  if (options.remoteReview) {
    const review = (scenes[0]! as unknown as { directory: { items: Array<{ members: Array<Record<string, unknown>> }> } })
      .directory.items[0]!.members.find(member => member.id === 'review')!;
    review.remote = { environmentId: 'env-mini', environmentName: 'Mac mini', remoteBotId: 'review', connected: true };
  }
  const adapter: FixtureConversations = fixtureConversations(scenes as never);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], ['review', { id: 'review', name: 'Review' }]]);
  const onPane = vi.fn();
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <ConversationView store={store} channelId="build" bots={bots} pane={null} onPane={onPane} onOpenWorker={() => undefined}
                          im={options.im === false ? null : surface} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  const root = await screen.findByTestId('conversation-build');
  await within(within(root).getByTestId('post-question')).findByText('Check the build');
  return { root, adapter, onPane, user: userEvent.setup() };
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

describe('local rich composer (M1.10)', () => {
  it('is the WYSIWYG box (no textarea) with Aa, emoji and @; the draft shows in it and Enter sends it as Markdown', async () => {
    writeDraft(scopeKey('build', null), { text: 'Ship **it** now', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
    const { root, adapter, user } = await mount(createMockLocalImExtras());
    const form = within(root).getByTestId('main-composer');
    expect(form.querySelector('textarea')).toBeNull();
    const input = within(form).getByTestId('main-composer-input');
    await waitFor(() => expect(input).toHaveTextContent('Ship it now'));
    expect(input.querySelector('.composer-md-bold')).toHaveTextContent('it');
    await user.click(within(form).getByTestId('main-composer-format'));
    const row = within(form).getByTestId('main-composer-formatting');
    expect([...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label')))
      .toEqual(['Bold', 'Italic', 'Strikethrough', 'Link', 'Numbered list', 'Bullet list', 'Quote', 'Inline code', 'Code block', 'Clear formatting']);
    await user.click(within(form).getByTestId('main-composer-emoji'));
    const picker = await screen.findByTestId('main-composer-emoji-picker');
    await user.type(within(picker).getByRole('combobox'), 'party popper');
    expect(await within(picker).findByRole('option', { name: 'party popper' })).toHaveTextContent('🎉');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('main-composer-emoji-picker')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(adapter.writes.filter(write => write.op === 'send')).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(adapter.writes.some(write => write.op === 'send')).toBe(true));
    const sent = adapter.writes.find(write => write.op === 'send')!.input as { text: string };
    expect(sent.text).toBe('Ship **it** now');
    await waitFor(() => expect(input).toHaveTextContent(''));
  });

  it('keeps the edited words as the scope draft', async () => {
    const { root } = await mount(createMockLocalImExtras());
    const input = within(root).getByTestId('main-composer-input');
    typeInto(input, 'Half a thought');
    await waitFor(() => expect(within(root).getByTestId('main-composer').querySelector('button[type="submit"]')).toBeEnabled());
  });

  it('is the same box outside IM, without a picture of the screen in "+"', async () => {
    const { root, user } = await mount(createMockLocalImExtras(), { im: false });
    const form = within(root).getByTestId('main-composer');
    expect(form.querySelector('textarea')).toBeNull();
    // One thing to add: the button does it, no menu.
    const input = within(form).getByTestId<HTMLInputElement>('main-composer-file-input');
    const chosen = vi.spyOn(input, 'click');
    await user.click(within(form).getByTestId('main-composer-attach'));
    expect(chosen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menuitem', { name: 'Take screenshot' })).toBeNull();
  });
});

describe('region capture in "+" (M1.11, gated on M1.H3)', () => {
  it('attaches the capture as a screenshot tile when the Host serves it (mocked)', async () => {
    const extras = createMockLocalImExtras();
    const { root, user } = await mount(extras);
    const form = within(root).getByTestId('main-composer');
    await user.click(within(form).getByTestId('main-composer-attach'));
    await user.click(screen.getByRole('menuitem', { name: 'Take screenshot' }));
    await waitFor(() => expect(extras.calls).toContain('capture:build:'));
    // Lands as a screenshot tile, like a pasted screenshot.
    expect(await within(form).findByTestId('main-composer-chips')).toHaveTextContent(/Screenshot/i);
  });

  it('is disabled with why when the Host has no IM capture', async () => {
    const { root, user } = await mount(createMockLocalImExtras({ without: ['capture'] }));
    await user.click(within(root).getByTestId('main-composer-attach'));
    const capture = screen.getByRole('menuitem', { name: 'Take screenshot' });
    expect(capture).toBeDisabled();
    expect(capture).toHaveAttribute('data-tip', expect.stringContaining('need an update'));
  });
});

describe('message action bar (M1.5) and edit (M1.7, gated on M1.H2)', () => {
  it('offers Reply in thread and Copy on a post; no Edit on a bot’s message', async () => {
    const { root, onPane, user } = await mount(createMockLocalImExtras());
    // userEvent.setup() installs its own clipboard: watch that one.
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    const bar = within(root).getByTestId('acts-question');
    expect(bar).toHaveAccessibleName('Message actions');
    await user.click(within(bar).getByTestId('act-reply-question'));
    expect(onPane).toHaveBeenCalledWith({ kind: 'thread', rootId: 'question' });
    await user.click(within(bar).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-copy-question'));
    expect(writeText).toHaveBeenCalledWith('Check the build');
    await waitFor(() => expect(screen.getByTestId('act-copy-question')).toHaveAccessibleName('Copied'));
    expect(within(root).getByTestId('acts-public')).toBeInTheDocument();
    await user.click(within(root).getByTestId('act-more-public'));
    expect(screen.getByTestId('more-menu-public')).toBeInTheDocument();
    expect(screen.queryByTestId('act-edit-public')).toBeNull();
    // Never an inspect / execution action.
    expect(within(bar).queryByRole('button', { name: /inspect|execution/i })).toBeNull();
  });

  it('edits the owner’s message inline and marks it (edited); remote bots keep the original', async () => {
    const extras = createMockLocalImExtras();
    const { root, user } = await mount(extras, { remoteReview: true });
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-edit-question'));
    const box = await within(root).findByTestId('edit-box-question-input');
    await waitFor(() => expect(box).toHaveTextContent('Check the build'));
    typeInto(box, 'Check the build on Windows too');
    await user.click(within(root).getByTestId('edit-box-question-save'));
    await waitFor(() => expect(within(root).getByTestId('post-question')).toHaveTextContent('Check the build on Windows too'));
    expect(within(root).getByTestId('edited-question')).toHaveTextContent('(edited)');
    expect(within(root).getByTestId('edit-hint-question')).toHaveTextContent('Remote bots keep the original');
    expect(extras.calls).toContain('edit:build:question');
  });

  it('keeps the editor open with the reason when the edit is refused', async () => {
    const { root, user } = await mount(createMockLocalImExtras({ editFails: 'Message changed elsewhere' }));
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(screen.getByTestId('act-edit-question'));
    const box = await within(root).findByTestId('edit-box-question-input');
    typeInto(box, 'Something else');
    await user.click(within(root).getByTestId('edit-box-question-save'));
    expect(await within(root).findByTestId('edit-error-question')).toHaveTextContent('Message changed elsewhere');
    expect(within(root).queryByTestId('edited-question')).toBeNull();
  });

  it('has no Edit while the Host serves no edits', async () => {
    const { root, user } = await mount(createMockLocalImExtras({ without: ['edit'] }));
    expect(within(root).getByTestId('acts-question')).toBeInTheDocument();
    await user.click(within(root).getByTestId('act-more-question'));
    expect(screen.getByTestId('more-menu-question')).toBeInTheDocument();
    expect(screen.queryByTestId('act-edit-question')).toBeNull();
  });
});
