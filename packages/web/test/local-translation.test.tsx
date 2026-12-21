// 0.8 translation in local IM (lane B, S06; PRD §4.7, I7; M1.7–M1.9):
// Translate in the hover bar shows the translation inline under the
// message (pair, shimmer, Retry, Hide); the composer's Languages toggle
// translates before sending — the message body is the translation and the
// owner's words show beneath it as Original; a failed or timed-out
// translation never sends (Retry, Send original); editing a translated send
// opens the original and translates again. IM-scoped records wait on M1.H2:
// everything is mocked through local IM extras `translation`.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from 'lexical';
import type { TranslationPreferences } from '@gian/shared';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface } from '../src/conversations/ConversationView.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { IM_TRANSLATE_TIMEOUT } from '../src/conversations/ImTranslation.js';
import { LocalImExtrasContext, type LocalImExtras } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras } from '../src/conversations/local-im-extras-mock.js';
import { clearScopeMemory, scopeKey, writeDraft } from '../src/conversations/scope-memory.js';
import { NO_PARTS } from '../src/im-composer/model.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
afterEach(() => { clearScopeMemory(); IM_TRANSLATE_TIMEOUT.ms = 45_000; });

const surface: ImSurface = { profileOf: () => null };
const PAIR: TranslationPreferences = { sending_language: 'en', reading_language: 'fr', agent_id: 'gian:openai-translation', model: 'gpt-5-mini' };

async function mount(extras: LocalImExtras, translation: TranslationPreferences | null = PAIR) {
  const adapter: FixtureConversations = fixtureConversations();
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], ['review', { id: 'review', name: 'Review' }]]);
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <ConversationView store={store} channelId="build" bots={bots} pane={null} onPane={() => undefined} onOpenWorker={() => undefined}
                          im={surface} translation={translation} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  const root = await screen.findByTestId('conversation-build');
  await within(within(root).getByTestId('post-question')).findByText('Check the build');
  return { root, adapter, user: userEvent.setup() };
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
const sends = (adapter: FixtureConversations) => adapter.writes.filter(write => write.op === 'send').map(write => (write.input as { text: string }).text);

describe('read translation (M1.8)', () => {
  it('shows the translation inline under the message with its pair, and hides / shows it again', async () => {
    const extras = createMockLocalImExtras();
    const { root, user } = await mount(extras);
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(within(root).getByTestId('act-translate-question'));
    const block = await within(root).findByTestId('reading-question');
    await waitFor(() => expect(block).toHaveAttribute('data-status', 'done'));
    expect(block).toHaveTextContent('English → French');
    expect(block).toHaveTextContent('Vérifier le build');
    expect(extras.calls).toContain('translate:read:build:question');
    await user.click(within(block).getByTestId('reading-question-hide'));
    expect(within(root).queryByTestId('reading-question')).toBeNull();
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(within(root).getByTestId('act-translate-question'));
    expect(within(root).getByTestId('reading-question')).toHaveTextContent('Vérifier le build');
  });

  it('renders translated Markdown with the message body renderer', async () => {
    const base = createMockLocalImExtras();
    const extras: LocalImExtras = {
      ...base,
      translate: async () => ({
        text: '**Deployment complete**\n\n- API `v2` ready\n- [Release notes](https://example.com/releases)',
        from: 'en', to: 'fr',
      }),
    };
    const { root, user } = await mount(extras);
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(within(root).getByTestId('act-translate-question'));
    const block = await within(root).findByTestId('reading-question');
    await waitFor(() => expect(block).toHaveAttribute('data-status', 'done'));
    expect(block.querySelector('strong')).toHaveTextContent('Deployment complete');
    expect(block.querySelector('code')).toHaveTextContent('v2');
    expect(block.querySelectorAll('ul > li')).toHaveLength(2);
    expect(block.querySelector('a')).toHaveAttribute('href', 'https://example.com/releases');
    expect(block).not.toHaveTextContent('**Deployment complete**');
    expect(block).not.toHaveTextContent('`v2`');
  });

  it('offers Retry after a failure, and a timeout fails the same way', async () => {
    const { root, user } = await mount(createMockLocalImExtras({ translateFails: 1 }));
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(within(root).getByTestId('act-translate-question'));
    const block = await within(root).findByTestId('reading-question');
    await waitFor(() => expect(block).toHaveAttribute('data-status', 'failed'));
    expect(block).toHaveTextContent('did not answer');
    await user.click(within(block).getByTestId('reading-question-retry'));
    await waitFor(() => expect(within(root).getByTestId('reading-question')).toHaveTextContent('Vérifier le build'));
  });

  it('times out', async () => {
    IM_TRANSLATE_TIMEOUT.ms = 30;
    const { root, user } = await mount(createMockLocalImExtras({ translateHangs: true }));
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(within(root).getByTestId('act-translate-question'));
    await waitFor(() => expect(within(root).getByTestId('reading-question')).toHaveTextContent('The translation timed out.'));
  });
});

describe('pre-send translation (M1.9)', () => {
  it('sends the translation; the owner’s words show beneath as Original', async () => {
    const extras = createMockLocalImExtras();
    writeDraft(scopeKey('build', null), { text: 'Merci de publier les notes de version dans #release.', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
    const { root, adapter, user } = await mount(extras);
    const toggle = within(root).getByTestId('main-composer-translate');
    expect(toggle).toHaveAttribute('title', expect.stringContaining('English'));
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const input = within(root).getByTestId('main-composer-input');
    await waitFor(() => expect(input).toHaveTextContent('Merci de publier les notes de version dans #release.'));
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(sends(adapter)).toEqual(['Please post the release notes to #release.']));
    const original = await within(root).findByTestId(/^original-/);
    expect(original).toHaveTextContent('Original · French → English');
    expect(original).toHaveTextContent('Merci de publier les notes de version dans #release.');
  });

  it('never sends when the translation times out: Send original sends the owner’s words', async () => {
    IM_TRANSLATE_TIMEOUT.ms = 30;
    writeDraft(scopeKey('build', null), { text: 'Ship it', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
    const { root, adapter, user } = await mount(createMockLocalImExtras({ translateHangs: true }));
    await user.click(within(root).getByTestId('main-composer-translate'));
    const input = within(root).getByTestId('main-composer-input');
    await waitFor(() => expect(input).toHaveTextContent('Ship it'));
    fireEvent.keyDown(input, { key: 'Enter' });
    const alert = await within(root).findByRole('alert');
    expect(alert).toHaveTextContent('Not sent: the translation failed. The translation timed out.');
    expect(sends(adapter)).toEqual([]);
    await user.click(within(alert).getByTestId('send-original'));
    await waitFor(() => expect(sends(adapter)).toEqual(['Ship it']));
    expect(within(root).queryByTestId(/^original-/)).toBeNull();
  });

  it('is disabled with why when the Host has no IM translation, or Settings › Chat is not set up', async () => {
    const gated = await mount(createMockLocalImExtras({ without: ['translation'] }));
    const toggle = within(gated.root).getByTestId('main-composer-translate');
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute('title', expect.stringContaining('needs an update'));
    await gated.user.click(within(gated.root).getByTestId('act-more-question'));
    expect(within(gated.root).getByTestId('more-menu-question')).toBeTruthy();
    expect(within(gated.root).queryByTestId('act-translate-question')).toBeNull();
  });

  it('asks for Settings › Chat when no translation provider is chosen', async () => {
    const { root } = await mount(createMockLocalImExtras(), { ...PAIR, agent_id: '', model: '' });
    expect(within(root).getByTestId('main-composer-translate')).toHaveAttribute('title', 'Set up translation in Settings › Chat first.');
  });
});

describe('re-editing a translated send (M1.7)', () => {
  it('opens the original, translates the edit again and updates both bodies', async () => {
    const extras = createMockLocalImExtras({ originals: { build: [{ entryId: 'question', original: 'Vérifier le build', from: 'fr', to: 'en' }] } });
    const { root, user } = await mount(extras);
    expect(await within(root).findByTestId('original-question')).toHaveTextContent('Vérifier le build');
    await user.click(within(root).getByTestId('act-more-question'));
    await user.click(within(root).getByTestId('act-edit-question'));
    const box = await within(root).findByTestId('edit-box-question-input');
    await waitFor(() => expect(box).toHaveTextContent('Vérifier le build'));
    typeInto(box, 'Merci de publier les notes de version dans #release.');
    await user.click(within(root).getByTestId('edit-box-question-save'));
    await waitFor(() => expect(within(root).getByTestId('post-question')).toHaveTextContent('Please post the release notes to #release.'));
    expect(within(root).getByTestId('original-question')).toHaveTextContent('Merci de publier les notes de version dans #release.');
    expect(within(root).getByTestId('edited-question')).toBeInTheDocument();
    expect(extras.calls).toEqual(expect.arrayContaining(['translate:send:build:question', 'edit:build:question', 'recordOriginal:build:question']));
  });
});
