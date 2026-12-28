// Published 0.7.4 regression (work item d8880f44): a thread with more than a
// few replies could not be scrolled and its composer fell out of the window.
// The pane inside Panel 2 kept `flex: none` (.cv-pane loads after the
// panel's `> *` rule at equal specificity), so it took its content's height,
// clipped by the panel. A thread now sits in its conversation's right
// sidebar (R-UI1). Guarded here: the height chain (tab → view → pane →
// reply list) lets the reply list
// scroll on its own, and the composer is the list's sticky last row (under
// the last reply while short, docked at the bottom once the replies
// overflow). The rendered check (40 replies and 2–3, small and
// large windows) is harness/probe-thread-scroll.mjs.
import { readFileSync } from 'node:fs';
import { act, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationThreadPane } from '../src/conversations/ConversationThreadPane.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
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
const ruleFor = (css: string, selector: string) => {
  const all = rules(css);
  return all.find(rule => rule.selectors.length === 1 && rule.selectors[0] === selector) ?? all.find(rule => rule.selectors.includes(selector));
};
const decl = (body: string, property: string) => new RegExp(`(^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim() ?? null;

describe('the thread pane fills its container, and its replies scroll', () => {
  const conversations = read('src/styles/conversations.css');
  const rightPane = read('src/styles/right-pane.css');

  it('the reply list is the scroller: flex 1, min-height 0, overflow auto', () => {
    const body = ruleFor(conversations, '.cv-pane-body')!;
    expect(decl(body.body, 'flex')).toBe('1');
    expect(decl(body.body, 'min-height')).toBe('0');
    expect(decl(body.body, 'overflow')).toBe('hidden auto');
    const pane = ruleFor(rightPane, '.right-pane')!;
    expect(decl(pane.body, 'display')).toBe('flex');
    expect(decl(pane.body, 'flex-direction')).toBe('column');
    expect(decl(pane.body, 'min-height')).toBe('0');
  });

  it('in the right sidebar the pane fills the conversation’s height (a bounded chain down from the tab)', () => {
    const view = ruleFor(rightPane, '.right-pane-page')!;
    expect(decl(view.body, 'display')).toBe('flex');
    expect(decl(view.body, 'height')).toBe('100%');
    expect(decl(view.body, 'min-height')).toBe('0');
    const cols = ruleFor(rightPane, '.right-pane-host')!;
    expect([decl(cols.body, 'display'), decl(cols.body, 'flex'), decl(cols.body, 'min-height')]).toEqual(['flex', '1', '0']);
    const host = ruleFor(conversations, '.cv-host-tab')!;
    expect(decl(host.body, 'height')).toBe('100%');
    expect(decl(host.body, 'min-height')).toBe('0');
  });

  it('the composer docks sticky at the bottom of the reply list', () => {
    const dock = ruleFor(conversations, '.cv-thread-dock')!;
    expect(decl(dock.body, 'position')).toBe('sticky');
    expect(decl(dock.body, 'bottom')).toBe('0');
    expect(decl(dock.body, 'background')).toBeTruthy();
  });

  it('gives the thread scroller enough top padding to clear the root row’s floating hover toolbar', () => {
    const body = ruleFor(conversations, '.cv-pane-body')!;
    const acts = ruleFor(read('../chat-ui/styles/message-row.css'), '.cv-acts')!;
    const topPadding = Number.parseFloat(decl(body.body, 'padding-top') ?? decl(body.body, 'padding')?.split(/\s+/)[0] ?? 'NaN');
    const actsTop = Number.parseFloat(decl(acts.body, 'top') ?? 'NaN');
    expect(Number.isFinite(topPadding)).toBe(true);
    expect(Number.isFinite(actsTop)).toBe(true);
    // .cv-acts sits above the row (negative top) with a 1px --shadow-2 ring and
    // focus-visible outline; the root row is the scroller's first child.
    expect(topPadding).toBeGreaterThanOrEqual(Math.abs(Math.min(0, actsTop)) + 1);
  });
});

describe('the thread composer is the reply list’s last row', () => {
  it('sits inside the scroller after the replies (so a short thread keeps it under the last reply)', async () => {
    const adapter = fixtureConversations();
    const store = new ConversationStore(adapter);
    await act(async () => { await store.loadDirectory(); });
    const thread = await act(async () => store.loadThread('build', 'question')) as ConversationThread;
    render(
      <LocaleProvider>
        <ConversationThreadPane thread={thread} kind="group" bots={new Map()} onSend={async () => undefined} />
      </LocaleProvider>,
    );
    const scroller = screen.getByTestId('thread-scroll');
    const composer = within(scroller).getByTestId('thread-composer');
    const dock = screen.getByTestId('thread-dock');
    expect(scroller.lastElementChild).toBe(dock);
    expect(dock).toContainElement(composer);
    // Every reply comes before it.
    const rows = [...scroller.querySelectorAll('[data-entry-id]')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
