// Drag-resizable right panes (0.7.4 owner review): the handle on a pane's
// left edge (drag, keyboard, double-click reset), bounded by today's width
// and ≈60% of the window while leaving the conversation room, remembered per
// pane kind; mounted on the conversation's Status / Thread pane and a
// channel bot's right pane.
import { useRef, type CSSProperties } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Session } from '@gian/shared';
import { backgroundScene, channelScene } from '@gian/shared/bot-channel-fixtures';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { MAIN_MIN_PX, PaneResizeHandle, paneMaxWidth, paneWidthKey, usePaneWidth } from '../src/components/pane-resize.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';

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

function Box({ container }: { container?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const control = usePaneWidth({ id: 'test', min: 380, max: () => paneMaxWidth(380, container ?? null), target: ref, cssVar: '--w' });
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

describe('the bounds', () => {
  it('runs from today’s width to ≈60% of the window, leaving the conversation room', () => {
    expect(paneMaxWidth(380, 1800, 2000)).toBe(1200);
    expect(paneMaxWidth(380, 1200, 2000)).toBe(1200 - MAIN_MIN_PX);
    expect(paneMaxWidth(380, 700, 2000)).toBe(380);
    expect(paneMaxWidth(380, null, 1000)).toBe(600);
  });
});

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
  async function open(pane: { kind: 'status' } | { kind: 'thread'; rootId: string }) {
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

  it('Status: a handle on its left edge; the width is remembered for Status', async () => {
    const view = await open({ kind: 'status' });
    await screen.findByTestId('status-pane');
    const grip = screen.getByTestId('pane-resize-conversation-status');
    const conversation = screen.getByTestId('conversation-build');
    expect(conversation.style.getPropertyValue('--cv-pane-width')).toBe('380px');
    fireEvent.keyDown(grip, { key: 'ArrowLeft', shiftKey: true });
    expect(conversation.style.getPropertyValue('--cv-pane-width')).toBe('444px');
    expect(localStorage.getItem(paneWidthKey('conversation-status'))).toBe('444');
    view.unmount();
    await open({ kind: 'status' });
    await screen.findByTestId('status-pane');
    expect(screen.getByTestId('conversation-build').style.getPropertyValue('--cv-pane-width')).toBe('444px');
  });

  it('Thread: its own handle and its own remembered width', async () => {
    localStorage.setItem(paneWidthKey('conversation-status'), '700');
    localStorage.setItem(paneWidthKey('conversation-thread'), '520');
    await open({ kind: 'thread', rootId: 'question' });
    await screen.findByTestId('thread-pane');
    expect(screen.getByTestId('pane-resize-conversation-thread')).toHaveAttribute('aria-valuenow', '520');
    expect(screen.getByTestId('conversation-build').style.getPropertyValue('--cv-pane-width')).toBe('520px');
  });
});

// A channel bot's right pane, in its session view (0.7.3 path).
const host = vi.hoisted(() => ({ channelVersion: 1 as number | undefined }));
const bot = vi.hoisted(() => ({
  id: 'release-captain', name: 'Release captain', instructions: '', agentId: 'agent-codex', modelId: null, effort: null,
  createdAt: 0, sessionId: 'session-bot', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
}));

function answer(path: string): unknown {
  if (path === '/api/pa/bots') return { bots: [bot], agents: [], enabled: true };
  if (path === '/api/pa/jobs') return { jobs: [] };
  if (path === '/api/pa/bots/release-captain') return { bot, ...(host.channelVersion ? { capabilities: { channelVersion: host.channelVersion } } : {}) };
  if (path.startsWith('/api/pa/bots/release-captain/channel')) return structuredClone(channelScene);
  if (path.startsWith('/api/pa/bots/release-captain/background')) return structuredClone(backgroundScene);
  if (path.startsWith('/api/pa/bots/release-captain/activity')) return {};
  return null;
}

vi.mock('../src/api.js', async importOriginal => {
  const never = () => new Promise<never>(() => {});
  return {
    ...(await importOriginal<typeof import('../src/api.js')>()),
    loadChanged: never,
    loadProxyModels: never,
    loadProxyCapabilities: async () => ({ capabilities: {} }),
    loadSlashCommands: never,
    loadSessionSlashCommands: never,
    loadNativeConfig: never,
    loadAgents: async () => [],
  };
});

describe('a channel bot’s right pane', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const body = answer(String(input));
      return body === null ? new Response('{}', { status: 404 })
        : new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    // Room for the pane beside the conversation.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('main-row') ? 1700 : 0;
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  function renderBot(session: Session) {
    const noop = vi.fn();
    const items: TranscriptItem[] = [];
    return render(
      <LocaleProvider locale="en">
        <SessionMain
          session={session} workspace={null} items={items} hydrated pending={false} queue={[]}
          onSend={noop} onSendSkill={noop} onStop={noop} onApprove={noop} onQueueAdd={noop} onQueueRemove={noop}
          onQueueUpdate={noop} onQueueClear={noop} onQueueSendNow={noop} onSteer={noop} onSetMode={noop}
          onSetModel={noop} onSetEffort={noop} onSetServiceTier={noop} onSetNativeConfig={noop} onShowLastTurnChanges={noop}
        />
      </LocaleProvider>,
    );
  }

  it('Status and its threads share one resizable slot, carried as --sp-width', async () => {
    localStorage.setItem('gian.statusPanel.open', '1');
    localStorage.setItem(paneWidthKey('bot-pane'), '560');
    const view = renderBot(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    await screen.findByTestId('bot-channel');
    const grip = await screen.findByTestId('pane-resize-bot-status');
    expect(grip).toHaveAttribute('aria-valuenow', '560');
    const area = view.container.querySelector<HTMLElement>('.main-row')!;
    await waitFor(() => expect(area.style.getPropertyValue('--sp-width')).toBe('560px'));
    fireEvent.click(await screen.findByTestId('thread-link-morning'));
    await screen.findByTestId('thread-pane');
    const threadGrip = await screen.findByTestId('pane-resize-bot-thread');
    fireEvent.doubleClick(threadGrip);
    await waitFor(() => expect(area.style.getPropertyValue('--sp-width')).toBe('380px'));
    expect(localStorage.getItem(paneWidthKey('bot-pane'))).toBeNull();
  });

  it('a floating pane has no handle and keeps its own width', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('main-row') ? 900 : 0;
    });
    localStorage.setItem('gian.statusPanel.open', '1');
    localStorage.setItem(paneWidthKey('bot-pane'), '560');
    const view = renderBot(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    await screen.findByTestId('bot-channel');
    fireEvent.click(await screen.findByTestId('thread-link-morning'));
    await screen.findByTestId('thread-pane');
    const area = view.container.querySelector<HTMLElement>('.main-row')!;
    await waitFor(() => expect(area.getAttribute('data-status-panel')).toBe('overlay'));
    expect(area.style.getPropertyValue('--sp-width')).toBe('380px');
    expect(screen.queryByTestId('pane-resize-bot-thread')).toBeNull();
    expect(screen.queryByTestId('pane-resize-bot-status')).toBeNull();
  });
});
