// R-UI3 (0.7.6): one composer width. Every composer reads the shared
// --composer-max-width token: as wide as the messages it goes to. v0.8.5: the
// messages of IM are as wide as their pane, so there the token says "none". A
// session, a bot, a Worker, a side chat and the page of a new session are a
// column in the middle (--chat-col, 760px).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationThreadPane } from '../src/conversations/ConversationThreadPane.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { ConversationThread } from '../src/conversations/shared-types.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
afterEach(() => clearScopeMemory());

// Tests run from packages/web (as the other stylesheet tests).
const read = (path: string) => readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selectors: selector!.split(',').map(part => part.trim().replace(/\s+/g, ' ')), body: body! }));
const decl = (body: string, property: string) => new RegExp(`(^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim() ?? null;
const rule = (path: string, selector: string) => rules(read(path)).find(candidate => candidate.selectors.includes(selector));
const TOKEN = 'var(--composer-max-width)';
const BOX = 'src/components/composer/composer.css';

describe('the shared composer width token', () => {
  it('is defined once, as the column of a session', () => {
    const tokens = read('src/styles/tokens.css');
    expect([...tokens.matchAll(/--composer-max-width\s*:\s*([^;]+);/g)].map(match => match[1]!.trim())).toEqual(['var(--chat-col)']);
    expect(/--chat-col\s*:\s*760px/.test(tokens)).toBe(true);
  });

  it('is lifted in IM, a conversation and a thread, and nowhere else', () => {
    const lifted = readdirSync('src/styles').filter(name => name.endsWith('.css') && name !== 'tokens.css')
      .flatMap(name => rules(read(join('src/styles', name))).filter(candidate => decl(candidate.body, '--composer-max-width')).map(candidate => ({ name, ...candidate })));
    expect(lifted.map(item => [item.name, item.selectors, decl(item.body, '--composer-max-width')])).toEqual([
      ['chat-column.css', ['.chat-column'], 'var(--chat-col)'],
      ['conversations.css', ['.cv-col', '.cv-thread-dock', '.cv-followed-reply'], 'none'],
    ]);
  });

  it('is read by the one box there is', () => {
    expect(decl(rule(BOX, '.composer')!.body, 'max-width')).toBe(TOKEN);
  });

  it('no composer rule anywhere sets its own max width (no - 16px, no thread-tab 804px, no --chat-col)', () => {
    const files = [
      ...readdirSync('src/styles').filter(name => name.endsWith('.css')).map(name => join('src/styles', name)),
      ...readdirSync('src/im-composer').filter(name => name.endsWith('.css')).map(name => join('src/im-composer', name)),
      BOX,
    ];
    const composerClass = /\.(?:[a-z0-9]+-)*composer$/;
    const offenders: string[] = [];
    for (const file of files) {
      for (const candidate of rules(read(file))) {
        const width = decl(candidate.body, 'max-width');
        if (!width) continue;
        const targets = candidate.selectors.some(selector => composerClass.test(selector.split(' ').at(-1)!.replace(/:[a-z-]+(\([^)]*\))?/g, '')));
        if (targets && width !== TOKEN) offenders.push(`${file}: ${candidate.selectors.join(', ')} { max-width: ${width} }`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('in a conversation, a thread and a session it stands 20 from the pane\u2019s sides and 24 from its bottom', () => {
    const sheet = 'src/styles/conversations.css', sizes = read('src/styles/sizes.css');
    expect([/--comp-side: ([^;]+);/, /--comp-bottom: ([^;]+);/].map(one => one.exec(sizes)?.[1])).toEqual(['20px', '24px']);
    // The line under it in a conversation, 24 high, is what stands between it and the bottom.
    expect(decl(rules(read(sheet)).find(one => one.selectors.join() === '.cv-col > :is(.cv-main-composer,.cv-selbar)')!.body, 'margin')).toBe('0 var(--comp-side)');
    expect(decl(rule(sheet, '.cv-thread-dock')!.body, 'padding')).toBe('8px var(--comp-side) 0');
    expect(decl(rule(BOX, '.composer-wrap')!.body, 'padding')).toBe('0 var(--comp-side) var(--comp-bottom)');
    // Messages have their own edge, and no column around them.
    const rows = '../chat-ui/styles/message-row.css';
    expect(decl(rule(rows, '.cv-msg')!.body, 'padding')).toBe('4px var(--msg-edge)');
    expect(decl(rule(rows, '.cv-view')!.body, '--msg-edge')).toBe('16px');
    expect(decl(rule('src/styles/message-row.css', '.cv-scroll')!.body, 'padding')).toBe('0 0 12px');
    expect(decl(rule(rows, '.cv-rows')!.body, 'max-width')).toBeNull();
  });

  it('a box that is very narrow gives its tools a second row: Send is never cut off', () => {
    const bar = rule(BOX, '.composer-bar')!.body;
    expect([decl(bar, 'flex-wrap'), decl(bar, 'height'), decl(bar, 'min-height'), decl(bar, 'overflow')]).toEqual(['wrap', null, 'var(--comp-tools-h)', null]);
    // The agent's options go into "…", and the "…" keeps its place.
    expect(decl(rule(BOX, '.composer-bar > .composer-options')!.body, 'min-width')).toBe('var(--comp-button)');
    // Send is at the right, also in a row of its own.
    expect(decl(rule(BOX, '.composer-send-group')!.body, 'margin-left')).toBe('auto');
  });

  it('the hint under the box is left out where it would lie over what the bots do', () => {
    const hint = rule(BOX, '.composer-hint')!.body, free = rule(BOX, '.composer-hint::before')!.body;
    // One line high: words that don't fit beside the free place are on the second.
    expect([decl(hint, 'flex-wrap'), decl(hint, 'height'), decl(hint, 'overflow')]).toEqual(['wrap', '24px', 'hidden']);
    expect([decl(free, 'flex'), decl(free, 'height')]).toEqual(['0 0 92px', '24px']);
    // And there the line under it keeps its whole width.
    expect(decl(rule(BOX, '.composer[data-typing]:focus-within ~ .cv-under')!.body, 'padding-right')).toBe('clamp(20px, (100% - 270px) * 99, 214px)');
  });
});

describe('every composer carries a class that reads the token', () => {
  async function runtime() {
    const store = new ConversationStore(fixtureConversations());
    store.start();
    await act(async () => { await store.loadDirectory(); });
    return createRuntime(store, null);
  }

  it.each([['channel', 'build'], ['bot DM', 'inbox-dm']])('the %s composer is .cv-composer.cv-main-composer', async (_name, channelId) => {
    const conversations = await runtime();
    render(
      <LocaleProvider>
        <HostConversationTab runtime={conversations} channelId={channelId} bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
      </LocaleProvider>,
    );
    const composer = within(await screen.findByTestId(`conversation-${channelId}`)).getByTestId('main-composer');
    expect(composer).toHaveClass('cv-composer', 'cv-main-composer');
  });

  it('the thread composer is a .cv-composer inside .cv-thread-dock', async () => {
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const thread = await act(async () => store.loadThread('build', 'question')) as ConversationThread;
    render(
      <LocaleProvider>
        <ConversationThreadPane thread={thread} kind="group" bots={new Map()} onSend={async () => undefined} />
      </LocaleProvider>,
    );
    const composer = screen.getByTestId('thread-composer');
    expect(composer).toHaveClass('cv-composer');
    expect(composer.parentElement).toHaveClass('cv-thread-dock');
  });

  it('conversations, sessions and New Session draw the one box, and nobody else draws one', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.tsx'));
    const drawn = (test: RegExp) => files.filter(name => test.test(readFileSync(join('src', name), 'utf8'))).sort();
    expect(drawn(/<ComposerBox\b/)).toEqual(['components/Composer.tsx', 'im-composer/ImComposer.tsx', 'views/new-session-view.tsx']);
    expect(drawn(/className=(?:"composer[ "]|\{cx\('composer')/)).toEqual(['components/composer/ComposerBox.tsx']);
  });
});
