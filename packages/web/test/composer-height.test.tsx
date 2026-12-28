// The box grows with the text up to half of its pane, then the text scrolls
// inside with the caret's line in view (0.7.6, one line only: the last one
// typed was all that showed). v0.8.5: every place has the one box, and half of
// the pane is the most in all of them (it was 40% in IM and a fixed 40% of the
// window in a session). jsdom lays nothing out: the box, the thread and the
// session with 1, 12 and 40 lines are measured in the browser (the PR's check).
import { readFileSync } from 'node:fs';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerBox } from '../src/components/composer/ComposerBox.js';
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
let height = 1000;
const resized = new Set<() => void>();
beforeEach(() => {
  height = 1000;
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.matches('.right-pane, .cv-col, [data-composer-pane]') ? height : 0; });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly run: () => void) {}
    observe(target: Element) { if (target.matches('.right-pane, .cv-col, [data-composer-pane]')) resized.add(this.run); }
    unobserve() { /* noop */ }
    disconnect() { resized.delete(this.run); }
  });
});
afterEach(() => { clearScopeMemory(); resized.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const most = (box: HTMLElement) => box.style.getPropertyValue('--composer-most');

describe('the box takes at most half of its pane', () => {
  it('and follows the pane when its height changes', () => {
    render(<LocaleProvider><main data-composer-pane><ComposerBox testId="box" onSubmit={() => {}}>words</ComposerBox></main></LocaleProvider>);
    const box = screen.getByTestId('box');
    expect(most(box)).toBe('500px');
    height = 601;
    act(() => { for (const run of [...resized]) run(); });
    expect(most(box)).toBe('300px');
  });

  it('half of the window where it stands in no pane', () => {
    render(<LocaleProvider><ComposerBox testId="box" onSubmit={() => {}}>words</ComposerBox></LocaleProvider>);
    expect(most(screen.getByTestId('box'))).toBe(`${Math.floor(window.innerHeight / 2)}px`);
  });

  it.each([['channel', 'build'], ['bot DM', 'inbox-dm']])('in a %s', async (_name, channelId) => {
    const store = new ConversationStore(fixtureConversations());
    store.start();
    await act(async () => { await store.loadDirectory(); });
    render(
      <LocaleProvider>
        <HostConversationTab runtime={createRuntime(store, null)} channelId={channelId} bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
      </LocaleProvider>,
    );
    expect(most(await screen.findByTestId('main-composer'))).toBe('500px');
  });

  it('in a thread', async () => {
    height = 640;
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const thread = await act(async () => store.loadThread('build', 'question')) as ConversationThread;
    render(
      <LocaleProvider>
        <aside className="right-pane">
          <ConversationThreadPane thread={thread} kind="group" bots={new Map()} onSend={async () => undefined} />
        </aside>
      </LocaleProvider>,
    );
    expect(most(screen.getByTestId('thread-composer'))).toBe('320px');
  });

  it('only the words give way: the tools, the files and an error keep their height', () => {
    const css = readFileSync('src/components/composer/composer.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const body = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, one]) => one!.split(',').some(part => part.trim() === selector)).map(([, , rules]) => rules).join(' ');
    expect(body('.composer')).toContain('max-height: max(var(--composer-most, 50vh), 120px)');
    expect(body('.composer > *')).toContain('flex: none');
    expect(body('.composer-text')).toContain('flex: 0 1 auto; min-height: 0');
    expect(body('.composer-rich-editor')).toContain('overflow-y: auto');
  });
});
