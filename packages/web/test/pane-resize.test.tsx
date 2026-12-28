// Drag-resizable right panes (0.7.4 owner review): the handle on a pane's
// left edge (drag, keyboard, double-click reset), bounded by its page,
// remembered per pane kind; mounted on the one right pane (RightPane.tsx),
// here in an IM conversation; a session's and a bot's in side-views.test.tsx.
import { useRef, type CSSProperties } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationPage } from '../src/components/ConversationPage.js';
import { PaneResizeHandle, paneWidthKey, usePaneWidth } from '../src/components/pane-resize.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});

let innerWidth: number;
beforeEach(() => {
  localStorage.clear();
  innerWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 2000 });
});
afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: innerWidth });
  clearScopeMemory();
});

/** A pointer event with a position (jsdom has no PointerEvent constructor everywhere). */
const pointer = (target: EventTarget, type: string, clientX: number) =>
  act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })); });

/** A pane that may take 60% of the window. */
function Box() {
  const ref = useRef<HTMLDivElement>(null);
  const control = usePaneWidth({ id: 'test', min: 380, max: () => Math.round(window.innerWidth * 0.6), target: ref, cssVar: '--w' });
  return (
    <LocaleProvider>
      <div ref={ref} data-testid="box" style={{ '--w': `${control.width}px` } as CSSProperties}>
        <PaneResizeHandle control={control} scope="test" />
      </div>
    </LocaleProvider>
  );
}

const handle = () => screen.getByTestId('pane-resize-test');
const shown = () => Number(handle().getAttribute('aria-valuenow'));
const live = () => screen.getByTestId('box').style.getPropertyValue('--w');

describe('the handle', () => {
  it('is a focusable vertical separator on the left edge with today’s width as its floor', () => {
    render(<Box />);
    expect(handle()).toHaveAttribute('role', 'separator');
    expect(handle()).toHaveAttribute('aria-orientation', 'vertical');
    expect(handle()).toHaveAttribute('aria-label', 'Resize panel');
    expect(handle()).toHaveAttribute('tabindex', '0');
    expect(handle()).toHaveAttribute('aria-valuemin', '380');
    expect(handle()).toHaveAttribute('aria-valuemax', '1200');
    expect(shown()).toBe(380);
    expect(handle().style.right).toBe('var(--w, 380px)');
  });

  it('widens while dragged left (no commit per pixel), within the bounds, and remembers the width', () => {
    render(<Box />);
    pointer(handle(), 'pointerdown', 1000);
    pointer(window, 'pointermove', 900);
    expect(live()).toBe('480px');
    expect(handle()).toHaveAttribute('data-dragging', 'true');
    expect(localStorage.getItem(paneWidthKey('test'))).toBeNull();
    pointer(window, 'pointermove', -5000);
    expect(live()).toBe('1200px');
    pointer(window, 'pointermove', 5000);
    expect(live()).toBe('380px');
    pointer(window, 'pointermove', 700);
    pointer(window, 'pointerup', 700);
    expect(shown()).toBe(680);
    expect(live()).toBe('680px');
    expect(localStorage.getItem(paneWidthKey('test'))).toBe('680');
    expect(handle()).not.toHaveAttribute('data-dragging');
  });

  it('puts a cancelled drag back', () => {
    render(<Box />);
    pointer(handle(), 'pointerdown', 1000);
    pointer(window, 'pointermove', 800);
    pointer(window, 'pointercancel', 800);
    expect(live()).toBe('380px');
    expect(localStorage.getItem(paneWidthKey('test'))).toBeNull();
  });

  it('keeps the width across a reload and resets it on double-click', () => {
    localStorage.setItem(paneWidthKey('test'), '640');
    const first = render(<Box />);
    expect(shown()).toBe(640);
    first.unmount();
    render(<Box />);
    expect(shown()).toBe(640);
    fireEvent.doubleClick(handle());
    expect(shown()).toBe(380);
    expect(localStorage.getItem(paneWidthKey('test'))).toBeNull();
  });

  it('resizes from the keyboard: ←/→ by 16 (Shift 64), Home and End', () => {
    render(<Box />);
    handle().focus();
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
    expect(shown()).toBe(396);
    fireEvent.keyDown(handle(), { key: 'ArrowLeft', shiftKey: true });
    expect(shown()).toBe(460);
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(shown()).toBe(444);
    fireEvent.keyDown(handle(), { key: 'End' });
    expect(shown()).toBe(1200);
    fireEvent.keyDown(handle(), { key: 'Home' });
    expect(shown()).toBe(380);
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(shown()).toBe(380);
    expect(localStorage.getItem(paneWidthKey('test'))).toBe('380');
  });

  it('fits a narrower window without forgetting the owner’s width', () => {
    localStorage.setItem(paneWidthKey('test'), '900');
    render(<Box />);
    expect(shown()).toBe(900);
    act(() => { window.innerWidth = 1000; window.dispatchEvent(new Event('resize')); });
    expect(shown()).toBe(600);
    expect(handle()).toHaveAttribute('aria-valuemax', '600');
    act(() => { window.innerWidth = 2000; window.dispatchEvent(new Event('resize')); });
    expect(shown()).toBe(900);
    expect(localStorage.getItem(paneWidthKey('test'))).toBe('900');
  });
});

describe('the conversation’s right pane', () => {
  async function open(pane: { kind: 'threads' } | { kind: 'thread'; rootId: string }) {
    const store = new ConversationStore(fixtureConversations());
    store.start();
    await act(async () => { await store.loadDirectory(); });
    const runtime = createRuntime(store, null);
    runtime.requestPane('build', pane);
    return render(
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
      </LocaleProvider>,
    );
  }

  it('a handle on its left edge; one width for all it shows, remembered', async () => {
    const view = await open({ kind: 'thread', rootId: 'question' });
    await screen.findByTestId('thread-pane');
    const host = () => screen.getByTestId('conversation-build').querySelector<HTMLElement>('.right-pane-host')!;
    const width = () => Number.parseInt(host().style.getPropertyValue('--right-pane-w'), 10);
    const at = width();
    fireEvent.keyDown(screen.getByTestId('pane-resize-conversation-thread'), { key: 'ArrowLeft', shiftKey: true });
    expect(width()).toBe(at + 64);
    expect(localStorage.getItem(paneWidthKey('conversation-thread'))).toBe(String(at + 64));
    view.unmount();
    await open({ kind: 'threads' });
    await screen.findByTestId('threads-pane');
    expect(width()).toBe(at + 64);
  });

  it('is 40 % of the page until somebody drags it, and the messages keep 300 px', async () => {
    const real = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
    let page = 1000;
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get(this: Element) { return this.classList.contains('right-pane-host') ? page : 0; } });
    try {
      await open({ kind: 'thread', rootId: 'question' });
      const grip = await screen.findByTestId('pane-resize-conversation-thread');
      expect(grip).toHaveAttribute('aria-valuenow', '400');
      act(() => { page = 1200; window.dispatchEvent(new Event('resize')); });
      expect(grip).toHaveAttribute('aria-valuenow', '480');
      expect(grip).toHaveAttribute('aria-valuemin', '300');
      expect(grip).toHaveAttribute('aria-valuemax', '900');
      act(() => { page = 700; window.dispatchEvent(new Event('resize')); });
      expect(grip).toHaveAttribute('aria-valuenow', '300');
    } finally { Object.defineProperty(Element.prototype, 'clientWidth', real); }
  });

  it('has its width also on a page that opens with it', () => {
    localStorage.setItem(paneWidthKey('page'), '300');
    render(
      <LocaleProvider>
        <ConversationPage pane={{ widthId: 'page', title: 'Tasks', testId: 'pane', onClose: () => {}, children: null }}>words</ConversationPage>
      </LocaleProvider>,
    );
    expect(screen.getByTestId('pane').parentElement!.style.getPropertyValue('--right-pane-w')).toBe('300px');
  });
});
