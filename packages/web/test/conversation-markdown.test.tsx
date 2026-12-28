// t076-md (owner report on 0.7.5: "Markdown in chat and threads looks bad").
// Since 0.7.4 a bot DM, channel or thread message body was a bare `.cv-bd`
// under the global `* { margin: 0; padding: 0 }` reset: headings fell back
// to the browser's 2em/1.5em bold sizes, lists lost their indent and
// bullets, paragraphs had no gap, code fell to the UA `monospace` (Courier)
// at body size, and quotes/tables/links were unstyled. The body now carries
// the Worker session transcript's Markdown classes (`msg-text md`), so both
// views read one set of rules (@gian/chat-ui chat-ui.css + gian-v2.css).
// The rendered comparison (computed styles, both sizes, main + sidebar) is
// the t076-md evidence; this guards the wiring and the CSS sources.
import { act, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { useState } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});

const SAMPLE = '# Title\n\nSome **bold** and `code`.\n\n- one\n  - nested\n\n> quote\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n| --- | --- |\n| 1 | 2 |';

/** The fixture rooms with every post/reply text replaced by SAMPLE. */
function withSample<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withSample) as T;
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = withSample(item);
  const kind = (value as { kind?: string }).kind;
  if ((kind === 'post' || kind === 'reply') && typeof out.text === 'string') out.text = SAMPLE;
  return out as T;
}

function View({ store, channelId, initial }: { store: ConversationStore; channelId: string; initial: RightPane }) {
  const [pane, setPane] = useState<RightPane>(initial);
  return (
    <LocaleProvider>
      <ConversationView store={store} channelId={channelId} bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined} />
    </LocaleProvider>
  );
}

describe('conversation Markdown uses the session transcript classes', () => {
  for (const [label, channelId] of [['channel', 'build'], ['bot DM', 'inbox-dm']] as const) {
    it(`${label}: every message body in the timeline and the thread sidebar is .msg-text.md`, async () => {
      const store = new ConversationStore(fixtureConversations(withSample(fixtureRooms())));
      await act(async () => { await store.loadDirectory(); });
      const rootId = channelId === 'build' ? 'question' : fixtureRooms()[1]!.thread.root.id;
      const { container } = render(<View store={store} channelId={channelId} initial={{ kind: 'thread', rootId }} />);
      const timeline = await screen.findByTestId('timeline');
      const pane = await screen.findByTestId('thread-pane');
      await within(pane).findAllByRole('heading', { name: 'Title' });
      const bodies = [...container.querySelectorAll('.cv-bd')];
      expect(bodies.length).toBeGreaterThanOrEqual(2);
      expect(bodies.some(body => timeline.contains(body))).toBe(true);
      expect(bodies.some(body => pane.contains(body))).toBe(true);
      for (const body of bodies) {
        expect(body.classList.contains('msg-text')).toBe(true);
        expect(body.classList.contains('md')).toBe(true);
        // The Markdown renders as elements those rules style.
        for (const tag of ['h1', 'strong', 'code', 'ul ul', 'blockquote', 'pre', 'table']) expect(body.querySelector(tag)).not.toBeNull();
        expect(body.querySelector(':scope > .md-table-scroll > table')).not.toBeNull();
      }
    });
  }
});

// Comments stripped; selector/body pairs of the flat rules (as conversation-css.test.ts).
const read = (path: string) => readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));

describe('conversation Markdown CSS guard', () => {
  it('limits Markdown layout overrides to compact Threads previews', () => {
    // A row sets names (--msg-*) that the Markdown rules read, and no rule of
    // its own on what a message says.
    for (const sheet of ['src/styles/message-row.css', '../chat-ui/styles/message-row.css']) {
      expect(rules(read(sheet)).filter(rule => /\.cv-bd\b/.test(rule.selector)), sheet).toEqual([]);
    }
    const cv = rules(read('src/styles/conversations.css')).filter(rule => /\.cv-bd\b/.test(rule.selector));
    const preview = '.cv-followed[data-compact] .cv-bd';
    expect(cv.map(rule => rule.selector)).toEqual([
      preview, preview + ':has(~ .cv-decision)', preview + '[data-overflow]', preview + '.md :is(ol, ul)',
      preview + '.md :is(p, ol, ul, li)', preview + '.md > * + *', preview + '.md :not(pre) > code',
    ]);
    expect(cv[0]!.body).not.toContain('line-clamp');
    // A question that waits is there in full, over its buttons.
    expect(cv[1]!.body.trim()).toBe('max-height: none;');
    expect(cv[2]!.body).toContain('mask-image');
    expect(cv[3]!.body).toContain('padding-inline-start: 2.2em');
    for (const rule of cv) {
      expect(rule.body).not.toMatch(/(^|;|\s)(font[\w-]*|letter-spacing|word-spacing|color)\s*:/);
    }
  });

  it('the session rules the conversation relies on exist in @gian/chat-ui', () => {
    const chat = rules(read('../chat-ui/styles/chat-ui.css'));
    const styled = (element: string) => chat.some(rule => rule.selector.split(',').map(part => part.trim()).includes(`.msg-text.md ${element}`));
    for (const element of ['h1', 'h2', 'h3', 'ul', 'pre', 'blockquote', 'table', 'th', 'a']) expect(styled(element), element).toBe(true);
    expect(chat.some(rule => rule.selector.split(',').map(part => part.trim()).includes('.msg-text.md > * + *'))).toBe(true);
    const code = chat.find(rule => rule.selector.split(',').map(part => part.trim()).includes('.msg-text code'))!;
    expect(code.body).toMatch(/font-family:\s*var\(--font-mono\)/);
  });
});

// t077-md: the Chat font family setting reaches message text. App.tsx sets
// --chat-font-family on body; .msg-text (session, DM, channel, thread) used
// to force var(--font-sans) through its `font` shorthand.
describe('message text follows the Chat font family setting', () => {
  it('gian-v2.css .msg-text takes its family from --chat-font-family (sans fallback)', () => {
    const msg = rules(read('src/styles/gian-v2.css')).find(rule => rule.selector === '.msg-text')!;
    expect(msg.body.trim()).toBe('font-family: var(--chat-font-family, var(--font-sans));');
  });

  it('code stays monospace: chat-ui gives inline code and fenced blocks --font-mono', () => {
    const chat = rules(read('../chat-ui/styles/chat-ui.css'));
    const body = (selector: string) => chat.find(rule => rule.selector.split(',').map(part => part.trim()).includes(selector))!.body;
    expect(body('.msg-text code')).toMatch(/font-family:\s*var\(--font-mono\)/);
    expect(body('.msg-text.md pre')).toMatch(/font-family:\s*var\(--font-mono\)/);
  });
});
