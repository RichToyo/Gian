// R-UI3 (0.7.6): one composer width. Every composer — bot DM, channel,
// thread (main area or right sidebar), session/Worker — reads the shared
// --composer-max-width token, which is the message column's width
// (--chat-col, 760px). 0.7.5 values: the DM/channel composer
// calc(var(--chat-col) - 16px) = 744px; a thread tab's 804px; the sidebar
// thread's uncapped; the session composer var(--chat-col) directly.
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

describe('the shared composer width token', () => {
  it('is defined once, as the message column’s width', () => {
    const tokens = read('src/styles/tokens.css');
    expect([...tokens.matchAll(/--composer-max-width\s*:\s*([^;]+);/g)].map(match => match[1]!.trim())).toEqual(['var(--chat-col)']);
    expect(/--chat-col\s*:\s*760px/.test(tokens)).toBe(true);
  });

  it.each([
    ['session / Worker', 'src/styles/gian-v2.css', '.composer'],
    ['session / Worker (coding)', 'src/styles/coding.css', '.composer'],
    ['every IM composer', 'src/styles/conversations.css', '.cv-composer'],
    ['bot DM and channel', 'src/styles/conversations.css', '.cv-main-composer'],
    ['thread in the right sidebar', 'src/styles/conversations.css', '.cv-thread-dock .cv-composer'],
    ['any right-pane composer', 'src/styles/conversations.css', '.cv-pane .cv-composer'],
    ['the 0.7.3 bot thread', 'src/styles/bot-channel.css', '.bc-comp'],
  ])('%s (%s %s) reads it', (_name, path, selector) => {
    const found = rule(path, selector);
    expect(found, `${selector} in ${path}`).toBeTruthy();
    expect(decl(found!.body, 'max-width')).toBe(TOKEN);
  });

  it('no composer rule anywhere sets its own max width (no - 16px, no thread-tab 804px, no --chat-col)', () => {
    const files = [
      ...readdirSync('src/styles').filter(name => name.endsWith('.css')).map(name => join('src/styles', name)),
      ...readdirSync('src/im-composer').filter(name => name.endsWith('.css')).map(name => join('src/im-composer', name)),
    ];
    const composerClass = /\.(?:[a-z0-9]+-)*composer$|\.bc-comp$/;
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

  it('in the right sidebar the thread composer fills it up to the max, centred when the sidebar is wider', () => {
    const composer = rule('src/styles/conversations.css', '.cv-thread-dock .cv-composer')!;
    expect(decl(composer.body, 'margin')).toBe('0 auto');
    const dock = rule('src/styles/conversations.css', '.cv-thread-dock')!;
    expect(decl(dock.body, 'padding')).toBe('0 10px 10px');
    // The DM/channel composer is the message column's width (.cv-scroll's
    // 24px gutters on each side), up to the same max.
    const main = rule('src/styles/conversations.css', '.cv-main-composer')!;
    expect(decl(main.body, 'width')).toBe('calc(100% - 48px)');
    expect(decl(rule('src/styles/conversations.css', '.cv-scroll')!.body, 'padding')).toBe('8px 24px 12px');
    expect(decl(rule('src/styles/conversations.css', '.cv-rows')!.body, 'max-width')).toBe('var(--chat-col)');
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
        <ConversationThreadPane thread={thread} kind="group" bots={new Map()} onClose={() => {}} onSend={async () => undefined} />
      </LocaleProvider>,
    );
    const composer = screen.getByTestId('thread-composer');
    expect(composer).toHaveClass('cv-composer');
    expect(composer.parentElement).toHaveClass('cv-thread-dock');
  });

  it('the bot DM composer (BotDmComposer) and the session composer use those classes', () => {
    expect(readFileSync('src/im-composer/BotDmComposer.tsx', 'utf8')).toMatch(/className="cv-main-composer bot-dm-composer"/);
    expect(readFileSync('src/im-composer/ImComposer.tsx', 'utf8')).toMatch(/className=\{`cv-composer im-composer \$\{className\}`\}/);
    expect(readFileSync('src/components/Composer.tsx', 'utf8')).toMatch(/className="composer"/);
    expect(readFileSync('src/views/new-session-view.tsx', 'utf8')).toMatch(/className="composer"/);
  });
});
