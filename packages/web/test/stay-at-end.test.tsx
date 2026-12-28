/**
 * A conversation left at its end stays there when its own size changes: the
 * row of tabs appears, the composer grows, the window is resized. It follows
 * new messages. A reader further up keeps their place. The rendered check with
 * real sizes is in the PR; here a test says what the sizes are
 * (scroller-layout.ts).
 */
import { readFileSync } from 'node:fs';
import { useLayoutEffect, useRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationThreadPane } from '../src/conversations/ConversationThreadPane.js';
import { ConversationView } from '../src/conversations/ConversationView.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory, readScroll, scopeKey } from '../src/conversations/scope-memory.js';
import type { ConversationHistory, ConversationThread } from '../src/conversations/shared-types.js';
import { useStayAtEnd } from '../src/utils/stay-at-end.js';
import { TabInFrontContext } from '../src/workbench/dirty-tabs.js';
import { fakeResizeObserver, sized, type Box } from './scroller-layout.js';

let paint: (element: Element) => void;
let byBorder: (element: Element) => boolean;
beforeEach(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  ({ paint, byBorder } = fakeResizeObserver());
});
afterEach(() => { vi.unstubAllGlobals(); clearScopeMemory(); });

/** How far the row of tabs pushes everything down. */
const ROW = 38;
const left = (element: HTMLElement) => element.scrollHeight - element.clientHeight - element.scrollTop;
const scroll = (element: HTMLElement, top: number) => { element.scrollTop = top; fireEvent.scroll(element); };

function List({ box, shown = 'build', last, laidOut }: { box: Box; shown?: string; last?: string | null;
  /** What the browser does with the new rows, before anybody can ask. */ laidOut?: ((element: HTMLElement) => void) | undefined }) {
  const ref = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const seen = useRef(false);
  useLayoutEffect(() => { if (ref.current) laidOut?.(ref.current); }, [laidOut]);
  useStayAtEnd(ref, shown, dock, last);
  return (
    <div data-testid="list" ref={element => {
      ref.current = element;
      if (!element || seen.current) return;
      seen.current = true;
      sized(element, box, element.querySelector<HTMLElement>('[data-dock]'));
      element.scrollTop = box.all;
    }}>
      <p>Messages <button type="button" aria-expanded={false}>Show more</button> <button type="button" aria-expanded={false} aria-haspopup="dialog">React</button></p>
      <div data-dock ref={dock}>Composer</div>
    </div>
  );
}
/** A list of 665 px seen through 276 px, at its end: the sizes of the window the defect was found in. */
function list(size: Partial<Box> = {}) {
  const box: Box = { view: 276, width: 600, all: 665, ...size };
  render(<List box={box} />);
  const element = screen.getByTestId('list');
  paint(element);
  return { box, element };
}

describe('a list that was at its end', () => {
  it('is still there when the row of tabs appears, and when it goes', () => {
    const { box, element } = list();
    expect(element.scrollTop).toBe(389);
    box.view -= ROW;
    paint(element);
    expect(element.scrollTop).toBe(389 + ROW);
    fireEvent.scroll(element);
    box.view += ROW;
    paint(element);
    expect(element.scrollTop).toBe(389);
  });

  it('is still there when a narrower window makes the messages longer', () => {
    const { box, element } = list();
    box.width = 420;
    box.all = 840;
    paint(element);
    expect(left(element)).toBe(0);
  });

  it.each(['before', 'after'])('is still there when a pane opens beside it, though the browser moved with the row on top of the view and says so %s the sizes', when => {
    const { box, element } = list();
    box.width = 360;
    box.all = 940;
    // 200 of the 275 px came above the first visible row.
    element.scrollTop = 389 + 200;
    if (when === 'before') fireEvent.scroll(element);
    paint(element);
    expect(left(element)).toBe(0);
    fireEvent.scroll(element);
    // And back, when the pane closes.
    box.width = 600;
    box.all = 665;
    element.scrollTop = 389;
    paint(element);
    expect(left(element)).toBe(0);
  });

  it('lets a jump that opens a pane be a jump', () => {
    const { box, element } = list();
    box.width = 360;
    box.all = 940;
    element.scrollTop = 120;
    paint(element);
    expect(element.scrollTop).toBe(120);
  });

  it('is still there when a composer docked inside it grows, line by line', () => {
    const { box, element } = list({ dock: 94 });
    for (const lines of [1, 2, 3]) {
      box.dock = 94 + lines * 22;
      box.all = 665 + lines * 22;
      paint(element.querySelector('[data-dock]')!);
      expect(left(element)).toBe(0);
    }
  });

  // The strip a pill gets over a composer is a border of it: its content stays as high as it was.
  it('hears of a composer whose border grows', () => {
    const { element } = list({ dock: 94 });
    expect(byBorder(element.querySelector('[data-dock]')!)).toBe(true);
  });

  it('is there for a message you just sent, though the row appears before the browser reports the scroll', () => {
    const { box, element } = list();
    scroll(element, 0);
    element.scrollTop = element.scrollHeight;
    box.view -= ROW;
    paint(element);
    expect(left(element)).toBe(0);
  });

  it('counts as there when the scroll is reported after the size changed', () => {
    const { box, element } = list();
    scroll(element, 100);
    // To 30 px above the end; by the time that is reported, the view is 38 px less tall.
    element.scrollTop = 359;
    box.view -= ROW;
    fireEvent.scroll(element);
    paint(element);
    expect(left(element)).toBe(30);
  });

  it('keeps its end behind another tab, where it has no size', () => {
    const { box, element } = list();
    box.view = 0;
    paint(element);
    box.view = 276 - ROW;
    paint(element);
    expect(left(element)).toBe(0);
  });
});

describe('a list that was not at its end', () => {
  it('keeps its place when the row of tabs appears and goes', () => {
    const { box, element } = list();
    scroll(element, 130);
    for (const by of [-ROW, ROW]) {
      box.view += by;
      paint(element);
      expect(element.scrollTop).toBe(130);
    }
  });

  it('keeps it when a taller view brought the end near: the reader didn’t go there', () => {
    const { box, element } = list();
    scroll(element, 389 - 60);
    box.view += ROW;
    paint(element);
    expect(left(element)).toBe(60 - ROW);
    box.view -= ROW;
    paint(element);
    expect(element.scrollTop).toBe(389 - 60);
  });

  it('keeps it when the reader scrolls up as the size changes', () => {
    const { box, element } = list();
    element.scrollTop = 130;
    box.view -= ROW;
    paint(element);
    expect(element.scrollTop).toBe(130);
  });

  it('is not taken past messages that came in below', () => {
    const { box, element } = list();
    box.all += 300;
    paint(element.firstElementChild!);
    expect(element.scrollTop).toBe(389);
    box.view -= ROW;
    paint(element);
    expect(element.scrollTop).toBe(389);
  });
});

describe('a list that follows new messages', () => {
  function chat() {
    const box: Box = { view: 276, width: 600, all: 665 };
    let shown = 'build';
    let last: string | null = 'm1';
    const view = render(<List box={box} last={last} />);
    const element = screen.getByTestId('list');
    paint(element);
    /** The list gets `by` px longer; `next`: what the view says is the last message. */
    const say = (next: string | null, by = 0, laidOut?: (element: HTMLElement) => void) => {
      if (!laidOut) box.all += by;
      last = next;
      view.rerender(<List box={box} shown={shown} last={last} laidOut={laidOut && (list => { box.all += by; laidOut(list); })} />);
      paint(element.firstElementChild!);
    };
    const show = (next: string) => { shown = next; };
    return { box, element, say, show };
  }

  it('goes along with each one, also when it is taller than the view', () => {
    const { element, say } = chat();
    for (const [index, by] of [70, 28, 900].entries()) {
      say(`m${index + 2}`, by);
      expect(left(element)).toBe(0);
    }
  });

  it('leaves a reader further up where they are, until they are back at the end', () => {
    const { element, say } = chat();
    scroll(element, 130);
    say('m2', 70);
    expect(element.scrollTop).toBe(130);
    scroll(element, element.scrollHeight);
    say('m3', 70);
    expect(left(element)).toBe(0);
  });

  it('goes along when the oldest message leaves as the next one comes: the browser moved the list, nobody scrolled', () => {
    const { element, say } = chat();
    // 120 px go at the top, 52 come at the end; the rows on the screen stay where they are.
    say('m2', 52 - 120, list => { list.scrollTop -= 120; });
    expect(left(element)).toBe(0);
    scroll(element, 130);
    say('m3', 52 - 60, list => { list.scrollTop -= 60; });
    expect(element.scrollTop).toBe(70);
    // A jump the browser has not reported yet, in the same moment.
    scroll(element, element.scrollHeight);
    element.scrollTop = 130;
    say('m4', 52 - 60, list => { list.scrollTop -= 60; });
    expect(element.scrollTop).toBe(70);
  });

  it('does not undo a jump the browser has not reported yet', () => {
    const { element, say } = chat();
    element.scrollTop = 130;
    say('m2', 70);
    expect(element.scrollTop).toBe(130);
  });

  it('goes along with what grows under the last message: a reaction, the line of replies, where it was delivered', () => {
    const { element, box, say } = chat();
    for (let i = 0; i < 3; i += 1) {
      say('m1', 28);
      expect(left(element)).toBe(0);
    }
    // As far from the end as before, not to it.
    scroll(element, element.scrollTop - 30);
    say('m1', 28);
    expect(left(element)).toBe(30);
    // The dialog of a reaction opens over the list: what it brings is followed.
    fireEvent.click(screen.getByRole('button', { name: 'React' }));
    say('m1', 28);
    expect(left(element)).toBe(30);
    // Rows above the view got taller in the same moment, and the browser went along with the one on top of it.
    box.all += 200;
    element.scrollTop += 120;
    paint(element.firstElementChild!);
    expect(left(element)).toBe(30);
    scroll(element, 130);
    say('m1', 28);
    expect(element.scrollTop).toBe(130);
  });

  it('unfolds in place what somebody opens by hand, and a new message leaves them there', () => {
    const { element, say } = chat();
    const top = element.scrollTop;
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    say('m1', 300);
    expect(element.scrollTop).toBe(top);
    say('m2', 70);
    expect(element.scrollTop).toBe(top);
  });

  it('leaves what came while nobody saw it below them: that is for the new-messages line', () => {
    const { element, box, say } = chat();
    say(null);
    say(null, 300);
    say('m5');
    expect(left(element)).toBe(300);
    box.view -= ROW;
    paint(element);
    expect(element.scrollTop).toBe(389);
    say('m6', 70);
    expect(element.scrollTop).toBe(389);
  });

  it('is still at its end when nothing came meanwhile', () => {
    const { element, box, say } = chat();
    say(null);
    // The composer is taller than before when it is back on screen.
    box.view -= 110;
    say('m1');
    expect(left(element)).toBe(0);
    say('m2', 70);
    expect(left(element)).toBe(0);
  });

  it('starts afresh for something else', () => {
    const { element, say, show } = chat();
    show('release');
    say('r9', 30);
    expect(element.scrollTop).toBe(389);
  });
});

describe('the strip kept free for the amber pill', () => {
  it('counts as covered: when it comes, the last message goes up over it, and a reader further up stays', () => {
    const { box, element } = list({ dock: 0 });
    const strip = (px: number) => { box.dock = px; box.all = 665 + px; paint(element.querySelector('[data-dock]')!); };
    strip(28);
    expect(left(element)).toBe(0);
    strip(0);
    expect(left(element)).toBe(0);
    scroll(element, 130);
    strip(28);
    expect(element.scrollTop).toBe(130);
  });

  it('is what both lists reserve: the timeline at its end, a thread in the dock of its composer', () => {
    const css = readFileSync('src/styles/message-row.css', 'utf8');
    expect(css).toContain('.cv-scroll[data-asked="true"] .cv-end { height: 28px; }');
    expect(css).toMatch(/\.cv-thread-dock:has\(> \.cv-pills > \.cv-pill-needs\) \{ border-top: 28px solid transparent; background-clip: padding-box; pointer-events: none; \}/);
    const view = readFileSync('src/conversations/ConversationView.tsx', 'utf8');
    expect(view).toContain('useStayAtEnd(scrollRef, `${scope} ${shown}`, news.endRef,');
  });
});

describe('the views that use it', () => {
  async function conversation({ inFront = true } = {}) {
    const host = fixtureConversations();
    const store = new ConversationStore(host);
    store.start();
    await act(async () => { await store.loadDirectory(); });
    const ui = (front: boolean) => (
      <LocaleProvider><TabInFrontContext.Provider value={front}>
        <ConversationView store={store} channelId="build" bots={new Map()} pane={null} onPane={() => {}} onOpenWorker={() => {}} />
      </TabInFrontContext.Provider></LocaleProvider>
    );
    const view = render(ui(inFront));
    const scroller = (await screen.findByTestId('timeline')).closest<HTMLElement>('.cv-scroll')!;
    return { ...view, scroller, host, front: (next: boolean) => view.rerender(ui(next)) };
  }
  /** A bot writes in #Build, or a reply under the question there. */
  async function arrive(host: ReturnType<typeof fixtureConversations>, text: string, box: Box, inThread = false) {
    const page = host.scenes[0]! as unknown as { history: ConversationHistory; thread: ConversationThread };
    const bot = page.thread.items.find(item => item.author.kind === 'bot')!.author;
    const seq = Math.max(...page.history.items.map(item => item.seq), ...page.thread.items.map(item => item.seq)) + 1;
    const message = { id: `new-${seq}`, seq, createdAt: 9000 + seq, author: bot, text, attachments: [], mentionedBotIds: [] };
    if (inThread) page.thread.items.push({ ...message, kind: 'reply', rootId: 'question', alsoSend: false });
    else page.history.items.push({ ...message, kind: 'post', summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false } });
    page.thread.revision = page.history.revision += 1;
    box.all += 70;
    act(() => host.emit({ channelId: 'build', epoch: page.history.epoch, revision: page.history.revision, reason: 'messages', ...(inThread ? { rootId: 'question' } : {}) }));
    await screen.findByText(text);
  }

  it('a conversation follows a bot’s message at its end, and not behind another tab or further up', async () => {
    const { scroller, host, front } = await conversation();
    const box = sized(scroller, { view: 276, width: 600, all: 665 });
    paint(scroller);
    scroll(scroller, 389);
    await arrive(host, 'Build passed.', box);
    expect(left(scroller)).toBe(0);
    front(false);
    await arrive(host, 'Release is out.', box);
    front(true);
    expect(left(scroller)).toBe(70);
    await arrive(host, 'Anything else?', box);
    expect(left(scroller)).toBe(140);
    scroll(scroller, box.all);
    await arrive(host, 'Good night.', box);
    expect(left(scroller)).toBe(0);
  });

  it('a thread follows a bot’s reply at its end', async () => {
    const host = fixtureConversations();
    const store = new ConversationStore(host);
    store.start();
    await act(async () => { await store.loadDirectory(); });
    render(<LocaleProvider><ConversationView store={store} channelId="build" bots={new Map()} pane={{ kind: 'thread', rootId: 'question' }} onPane={() => {}} onOpenWorker={() => {}} /></LocaleProvider>);
    const scroller = await screen.findByTestId('thread-scroll');
    const box = sized(scroller, { view: 408, width: 400, all: 585, dock: 94 }, screen.getByTestId('thread-dock'));
    paint(scroller);
    scroll(scroller, 177);
    await arrive(host, 'Both runners are green.', box, true);
    expect(left(scroller)).toBe(0);
    scroll(scroller, 60);
    await arrive(host, 'Merged.', box, true);
    expect(scroller.scrollTop).toBe(60);
  });

  it('a conversation: the end stays, a jump to an entry isn’t undone', async () => {
    const { scroller } = await conversation();
    const box = sized(scroller, { view: 276, width: 600, all: 665 });
    paint(scroller);
    scroll(scroller, 389);
    box.view -= ROW;
    paint(scroller);
    expect(left(scroller)).toBe(0);
    // A jump puts an older entry in the middle; the composer grows under it.
    scroller.scrollTop = 40;
    box.view -= 66;
    paint(scroller);
    fireEvent.scroll(scroller);
    paint(scroller);
    expect(scroller.scrollTop).toBe(40);
  });

  it('a conversation left at its end is back there although the row of tabs came meanwhile', async () => {
    const first = await conversation();
    sized(first.scroller, { view: 276, width: 600, all: 665 });
    scroll(first.scroller, 389);
    first.unmount();
    const scope = scopeKey('build', null);
    expect(readScroll(scope, 276)).toBe(389);
    expect(readScroll(scope, 276 - ROW)).toBe(389 + ROW);
    // A taller view doesn't take it further back.
    expect(readScroll(scope, 500)).toBe(389);
    const size = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(276 - ROW);
    try {
      expect((await conversation()).scroller.scrollTop).toBe(389 + ROW);
    } finally {
      size.mockRestore();
    }
  });

  it('a conversation left further up is back at the same message', async () => {
    const { scroller } = await conversation();
    sized(scroller, { view: 276, width: 600, all: 665 });
    scroll(scroller, 130);
    expect(readScroll(scopeKey('build', null), 276 - ROW)).toBe(130);
  });

  it('a thread: the end stays when its composer grows and when the row appears', async () => {
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const thread = await act(async () => store.loadThread('build', 'question')) as ConversationThread;
    render(<LocaleProvider><ConversationThreadPane thread={thread} kind="group" bots={new Map()} onClose={() => {}} onSend={async () => undefined} /></LocaleProvider>);
    const scroller = screen.getByTestId('thread-scroll');
    const box = sized(scroller, { view: 408, width: 400, all: 585, dock: 94 }, screen.getByTestId('thread-dock'));
    paint(scroller);
    scroll(scroller, 177);
    box.dock = 160;
    box.all += 66;
    paint(screen.getByTestId('thread-dock'));
    expect(left(scroller)).toBe(0);
    box.view -= ROW;
    paint(scroller);
    expect(left(scroller)).toBe(0);
    // What is kept is the last reply, not the composer below it.
    fireEvent.scroll(scroller);
    expect(readScroll(scopeKey('build', 'question'), 408 - 94)).toBe(177 + 66 + ROW);
  });
});
