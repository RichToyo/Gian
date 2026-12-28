// v0.8.5: a conversation shorter than its window rests on the message box, with
// its beginning over it; a thread starts at the top as before. Where the rows
// are, frame by frame, is measured in a browser: harness/check-short-conversation.mjs.
import { readFileSync } from 'node:fs';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

type Page = { nextCursor: string | null; historyTruncated?: boolean; items: unknown[] };
async function show(channelId: string, change: (history: Page) => void = () => {}, pane: RightPane = null) {
  const adapter = fixtureConversations();
  change(adapter.scenes[channelId === 'build' ? 0 : 1]!.history as unknown as Page);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  render(<LocaleProvider><ConversationView store={store} channelId={channelId} bots={new Map()} pane={pane} onPane={() => undefined} onOpenWorker={() => undefined} /></LocaleProvider>);
  await act(async () => { await store.loadHistory(channelId); });
}
const beginning = () => screen.queryByTestId('conversation-beginning');

describe('the beginning of a conversation', () => {
  it('is over the first day of a channel and of a DM', async () => {
    await show('build');
    expect(beginning()).toHaveTextContent('This is the beginning of #Build.');
    const rows = screen.getByTestId('timeline');
    expect(beginning()!.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is all that an empty DM has', async () => {
    await show('inbox-dm', history => { history.items = []; });
    expect(beginning()).toHaveTextContent('This is the beginning of your messages with Inbox.');
    expect(screen.getByTestId('timeline')).toBeEmptyDOMElement();
  });

  it.each<[string, (history: Page) => void]>([
    ['there are earlier messages to load', history => { history.nextCursor = 'question'; }],
    ['older ones are gone for good', history => { history.historyTruncated = true; }],
  ])('is not there while %s', async (_when, change) => {
    await show('build', change);
    expect(await screen.findByTestId('timeline')).toBeInTheDocument();
    expect(beginning()).toBeNull();
  });
});

describe('what rests on the message box', () => {
  const sheet = readFileSync('src/styles/message-row.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const source = (path: string) => readFileSync(`src/${path}`, 'utf8');

  it('is the list of a channel, a DM, a session and a bot’s page, and no thread or side chat', async () => {
    expect(sheet).toMatch(/\.cv-rests \{ align-content: safe end; \}/);
    expect(source('views/SessionMain.tsx')).toContain('className="main-scroll cv-scroll cv-rests"');
    await show('build', undefined, { kind: 'thread', rootId: 'question' });
    expect(document.querySelectorAll('.cv-rests')).toHaveLength(1);
    expect(screen.getByTestId('timeline').parentElement).toHaveClass('cv-rests');
    expect(await screen.findByTestId('thread-scroll')).not.toHaveClass('cv-rests');
    expect(source('components/SideChatDock.tsx')).not.toContain('cv-rests');
  });
});
