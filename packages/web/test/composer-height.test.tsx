// 0.7.6 (owner, R-UI3 corrected to MAX HEIGHT): in 0.7.5 the IM composer
// kept its textarea at `rows` — 1 line in a bot DM or channel, 2 in a
// thread — so with more lines typed only the last one showed (reproduced on
// 98b18a1: 12 and 40 typed lines left a 22px box). Now the box grows with
// the text up to the larger of 8 lines and 40% of its pane (capped at 70%),
// then scrolls inside with the caret's line in view. The rendered check
// (DM, channel, sidebar thread; 3/12/40 lines; 1440×900 and 1024×640) is in
// the Wave A report.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationThreadPane } from '../src/conversations/ConversationThreadPane.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { ConversationThread } from '../src/conversations/shared-types.js';
import { composerBoxHeight, GROW_MIN_LINES } from '../src/im-composer/auto-grow.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
afterEach(() => clearScopeMemory());

describe('the composer box height', () => {
  const lineHeight = 20;
  it('is one line empty, and as tall as the text while it fits', () => {
    expect(composerBoxHeight({ content: 20, lineHeight, minLines: 1, pane: 800 })).toEqual({ height: 20, scrolls: false });
    expect(composerBoxHeight({ content: 0, lineHeight, minLines: 1, pane: 800 })).toEqual({ height: 20, scrolls: false });
    expect(composerBoxHeight({ content: 240, lineHeight, minLines: 1, pane: 800 })).toEqual({ height: 240, scrolls: false });
  });

  it('stops at 40% of the pane, then scrolls inside', () => {
    expect(composerBoxHeight({ content: 2000, lineHeight, minLines: 1, pane: 1000 })).toEqual({ height: 400, scrolls: true });
  });

  it('allows at least 8 lines in a short pane, but never past 70% of it', () => {
    expect(composerBoxHeight({ content: 2000, lineHeight, minLines: 1, pane: 300 })).toEqual({ height: GROW_MIN_LINES * lineHeight, scrolls: true });
    expect(composerBoxHeight({ content: 2000, lineHeight, minLines: 1, pane: 200 })).toEqual({ height: 140, scrolls: true });
    expect(composerBoxHeight({ content: 2000, lineHeight, minLines: 1, pane: null })).toEqual({ height: GROW_MIN_LINES * lineHeight, scrolls: true });
  });
});

/** jsdom lays nothing out: give the textarea a content height per line of text. */
function layOut(lineHeight = 20, paneHeight = 1000) {
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true, get(this: HTMLTextAreaElement) { return Math.max(1, this.value.split('\n').length) * lineHeight; },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true, get(this: HTMLElement) { return this.matches('.cv-pane, .cv-col') ? paneHeight : 0; },
  });
  const style = window.getComputedStyle;
  window.getComputedStyle = ((element: Element) => {
    const computed = style(element);
    return element instanceof HTMLTextAreaElement ? Object.assign(Object.create(computed), { lineHeight: `${lineHeight}px` }) : computed;
  }) as typeof window.getComputedStyle;
  return () => {
    delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    window.getComputedStyle = style;
  };
}
const lines = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i + 1}`).join('\n');

describe('the shared composer grows with its text (bot DM, channel, thread)', () => {
  it.each([['channel', 'build'], ['bot DM', 'inbox-dm']])('the %s composer: 1 line, 12 lines, then capped and scrolling at the end', async (_name, channelId) => {
    const restore = layOut();
    try {
      const store = new ConversationStore(fixtureConversations());
      store.start();
      await act(async () => { await store.loadDirectory(); });
      render(
        <LocaleProvider>
          <HostConversationTab runtime={createRuntime(store, null)} channelId={channelId} bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
        </LocaleProvider>,
      );
      const box = (await screen.findByTestId('main-composer')).querySelector('textarea')!;
      expect(box.style.height).toBe('20px');
      fireEvent.change(box, { target: { value: lines(12) } });
      expect(box.style.height).toBe('240px');
      expect(box.style.overflowY).toBe('hidden');
      fireEvent.change(box, { target: { value: lines(40) } });
      box.setSelectionRange(box.value.length, box.value.length);
      fireEvent.change(box, { target: { value: `${lines(40)}\nmore` } });
      expect(box.style.height).toBe('400px');
      expect(box.style.overflowY).toBe('auto');
      // The caret's line (the end) is in view.
      expect(box.scrollTop).toBe(box.scrollHeight);
    } finally { restore(); }
  });

  it('the thread composer, the same (from one line)', async () => {
    const restore = layOut(20, 600);
    try {
      const store = new ConversationStore(fixtureConversations());
      await act(async () => { await store.loadDirectory(); });
      const thread = await act(async () => store.loadThread('build', 'question')) as ConversationThread;
      render(
        <LocaleProvider>
          <div className="cv-pane">
            <ConversationThreadPane thread={thread} kind="group" bots={new Map()} onClose={() => {}} onSend={async () => undefined} />
          </div>
        </LocaleProvider>,
      );
      const box = screen.getByTestId('thread-composer').querySelector('textarea')!;
      expect(box).toHaveAttribute('rows', '1');
      expect(box.style.height).toBe('20px');
      fireEvent.change(box, { target: { value: lines(5) } });
      expect(box.style.height).toBe('100px');
      fireEvent.change(box, { target: { value: lines(40) } });
      expect(box.style.height).toBe('240px'); // 40% of a 600px sidebar
      expect(box.style.overflowY).toBe('auto');
    } finally { restore(); }
  });
});
