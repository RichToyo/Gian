/**
 * Side Chat surface (gian.proxy/2.0 proposal §10.5) — component-level
 * contract over the REAL operation dispatcher + store. Since 0.7.0 each Side
 * Chat is an ordinary tab:
 *
 * - the conversation menu: "New Side Chat" (gated, with its reason) and
 *   "Side chats (N) ›" listing the existing ones to reopen;
 * - starting one: a client-minted id dispatched with `sidechat:create`, so
 *   the tab opens right away (creating → the record → the conversation);
 *   a failed create shows in the tab and as a toast;
 * - the tab: "Side chat · from <parent>" with the parent clickable, the
 *   isolated transcript, reload recovery (resume dispatched once, recovering
 *   blocks sends, failure keeps content + offers close), the shared
 *   Transcript/Composer pipeline, snapshot `state`-driven turn running;
 * - the delete flow (§10.5.4): 4-clause confirm, cancel keeps everything,
 *   confirm → pending/closing (never flips back), success removes, failure
 *   keeps + retry;
 * - the parent-session delete cascade (use-topbar-model): the confirm lists
 *   the still-open Side Chats AND the delete carries their ids as
 *   `confirmed_sidechat_ids` (Host requirement);
 * - no `resumeRef` ever reaches rendered output or an outgoing WS message.
 */
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { fakeResizeObserver, sized } from './scroller-layout.js';
import type { ReactNode } from 'react';
import type {
  ClientToServerMessage,
  EventEnvelope,
  ServerToClientMessage,
  Session,
  SideChatInfo,
} from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { typeInlineComposer } from './inline-composer-test-utils.js';

import {
  __resetSideChatResumeMarksForTests,
  SideChatTab,
  startSideChat,
} from '../src/components/SideChatDock.js';
import { injectComposerContextItems } from '../src/components/Composer.js';
import { conversationMenuEntries } from '../src/workbench/conversation-menu.js';
import { MenuProvider, useAnchoredMenu } from '../src/ui/index.js';
import { useOperationDispatch } from '../src/operations/use-operations.js';
import { useTopbarModel } from '../src/controllers/use-topbar-model.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import {
  createOperationDispatcher,
  type OperationDispatcher,
  type OperationTransport,
} from '../src/operations/dispatcher.js';
import { createOperationStore, type OperationStore } from '../src/operations/store.js';
import {
  OperationDispatcherProvider,
  OperationStoreProvider,
} from '../src/operations/use-operations.js';
import { ChatPanelOpenContext } from '../src/presentation/chat-panel.js';
// Side effects: register the product operation definitions under test.
import '../src/operations/session.js';
import '../src/operations/message.js';
import '../src/operations/approval.js';
import '../src/operations/sidechat.js';
import { applyEnvelope } from '../src/transcript/apply.js';
import type { TranscriptItem } from '../src/types.js';

// The dock's fixed Composer discovers executor capabilities lazily — keep the REST
// layer inert (catalog parsing itself is covered by composer-catalog.test).
vi.mock('../src/api.js', () => ({
  loadProxyCapabilities: vi.fn(async () => ({})),
  loadProxyModels: vi.fn(async () => []),
  loadProxyModes: vi.fn(async () => []),
  loadSlashCommands: vi.fn(async () => []),
  loadSessionSlashCommands: vi.fn(async () => []),
  loadNativeConfig: vi.fn(async () => null),
  loadResolvedProxyCatalog: vi.fn(async () => ({})),
}));

class FakeTransport implements OperationTransport {
  sent: ClientToServerMessage[] = [];
  private messageListeners = new Set<(msg: ServerToClientMessage) => void>();
  private stateListeners = new Set<(state: 'connecting' | 'open' | 'closed', attempt: number) => void>();

  send(msg: ClientToServerMessage): void {
    this.sent.push(msg);
  }

  onMessage(listener: (msg: ServerToClientMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onState(listener: (state: 'connecting' | 'open' | 'closed', attempt: number) => void): () => void {
    this.stateListeners.add(listener);
    listener('open', 0);
    return () => this.stateListeners.delete(listener);
  }

  /** Settle the run that sent message `sent[sentIndex]` (default: latest). */
  settle(ok: boolean, error?: { code: string; message: string }, sentIndex = -1): void {
    const message = this.sent.at(sentIndex) as ClientToServerMessage & { request_id?: string };
    expect(message?.request_id, 'every dispatched WS message carries a request_id').toBeTruthy();
    this.emit({
      type: 'operation:result',
      request_id: message.request_id!,
      request_type: message.type,
      ok,
      ...(error ? { error } : {}),
    });
  }

  emit(message: ServerToClientMessage): void {
    for (const listener of this.messageListeners) listener(message);
  }

  sentOfType(type: ClientToServerMessage['type']) {
    return this.sent.filter(message => message.type === type);
  }
}

const PARENT = {
  id: 's-parent',
  name: 'Parent session',
  type: 'coding',
  task_id: null,
  workspace_id: 'w-1',
  executor: 'codex',
  model: 'gpt-5.6-sol',
  approval_mode: 'ask',
  native_config_options: [],
  thinking_effort: 'high',
  status: 'done',
  completed_at: null,
  worktree_outcome: null,
} as unknown as Session;

let recordSeq = 0;
function sideChat(
  id: string,
  status: SideChatInfo['status'] = 'open',
  state: SideChatInfo['state'] = 'idle',
): SideChatInfo {
  recordSeq += 1;
  return {
    id,
    parent_session_id: 's-parent',
    ordinal: recordSeq,
    name: null,
    stream_id: `stream-${id}`,
    state,
    status,
    anchor: { type: 'turn', turn_id: 't_parent', source_turn_id: 'provider-turn-parent' },
    session_config: {},
    last_error: status === 'unavailable' ? 'resume reference invalidated' : null,
    uncertain_turn_id: null,
    events: [],
    user_inputs: [],
    created_at: `2026-08-20T08:${String(recordSeq).padStart(2, '0')}:00.000Z`,
    updated_at: '2026-08-20T08:00:00.000Z',
  } as unknown as SideChatInfo;
}

/** A standard event sequence applied through the REAL transcript pipeline —
 *  assistant text, a tool card, an interaction (approval), a command, and a
 *  reasoning card (§10.5: a Side Chat renders whatever the runtime produces). */
function sideChatEventItems(sidechatId: string): TranscriptItem[] {
  let items: TranscriptItem[] = [];
  const apply = (envelope: Partial<EventEnvelope> & Pick<EventEnvelope, 'call_id'>) => {
    items = applyEnvelope(items, {
      session_id: sidechatId,
      turn: 1,
      ts: 1_700_000_000_000,
      event: 'event',
      data: {},
      ...envelope,
    } as EventEnvelope, 'codex');
  };
  apply({ call_id: 'c-msg', event: 'assistant_text', data: { text: 'side answer', itemId: 'm-1' } });
  apply({
    call_id: 'c-tool',
    display: { type: 'activity.tool', data: { itemId: 't-1', title: 'Read', input: '/tmp/a.ts', status: 'success' } } as never,
  });
  apply({
    call_id: 'c-approval',
    display: {
      type: 'interaction.approval',
      data: { approvalId: 'ap-1', subject: 'rm -rf /tmp/x', description: 'dangerous' },
    } as never,
  });
  apply({
    call_id: 'c-cmd',
    display: { type: 'activity.command', data: { itemId: 'cmd-1', command: 'ls', stdout: 'a.ts', status: 'success' } } as never,
  });
  apply({
    call_id: 'c-reason',
    display: { type: 'activity.reasoning', data: { itemId: 'r-1', text: 'thinking it over' } } as never,
  });
  return items;
}

interface Harness {
  store: OperationStore;
  transport: FakeTransport;
  dispatcher: OperationDispatcher;
}

const liveDispatchers: OperationDispatcher[] = [];

function makeHarness(): Harness {
  const store = createOperationStore();
  const transport = new FakeTransport();
  const dispatcher = createOperationDispatcher({ store, transport });
  liveDispatchers.push(dispatcher);
  return { store, transport, dispatcher };
}

function Providers({ harness, children }: { harness: Harness; children: ReactNode }) {
  return (
    <LocaleProvider locale="en">
      <OperationStoreProvider store={harness.store}>
        <OperationDispatcherProvider dispatcher={harness.dispatcher}>
          {children}
        </OperationDispatcherProvider>
      </OperationStoreProvider>
    </LocaleProvider>
  );
}

/** One Side Chat tab (the record keyed by its id; `items` per id). */
function TabUnderTest(props: {
  sideChats: SideChatInfo[];
  items?: Record<string, TranscriptItem[]>;
  sideChatId?: string;
  onClosed?: (sidechatId: string) => void;
  onOpenParent?: () => void;
}) {
  const id = props.sideChatId ?? props.sideChats.at(-1)?.id ?? 'sc-none';
  return (
    <SideChatTab
      parent={PARENT}
      sideChat={props.sideChats.find(entry => entry.id === id) ?? null}
      sideChatId={id}
      items={props.items?.[id] ?? []}
      onOpenParent={props.onOpenParent ?? (() => {})}
      onClosed={props.onClosed ?? (() => {})}
    />
  );
}

function renderDock(harness: Harness, props: Parameters<typeof TabUnderTest>[0]) {
  const view = render(<Providers harness={harness}><TabUnderTest {...props} /></Providers>);
  return {
    ...view,
    rerenderTab: (next: Parameters<typeof TabUnderTest>[0]) => view.rerender(
      <Providers harness={harness}><TabUnderTest {...next} /></Providers>,
    ),
  };
}

beforeEach(() => {
  recordSeq = 0;
  __resetFeedback();
  __resetSideChatResumeMarksForTests();
});

afterEach(() => {
  __resetFeedback();
  __resetSideChatResumeMarksForTests();
  while (liveDispatchers.length > 0) liveDispatchers.pop()!.dispose();
});

// ─── Conversation menu (the entry point) ────────────────────────────────────

describe('conversation menu Side Chat entries', () => {
  const t = (key: string) => EN[key] ?? key;
  function menu(extras: Parameters<typeof conversationMenuEntries>[1]) {
    return conversationMenuEntries(null, { otherSide: 'right', ...extras }, t);
  }
  function item(entries: ReturnType<typeof menu>, id: string) {
    const entry = entries.find(candidate => candidate.id === id);
    if (!entry || entry.kind === 'separator' || entry.kind === 'header') throw new Error(`no ${id} entry`);
    return entry;
  }

  it('"New Side Chat" is always listed with its reason, greyed when gating disallows it', () => {
    const entry = item(menu({ sideChat: { disabled: true, title: 'Runtime has no side-context primitive.', onOpen: () => {} } }), 'side-chat');
    expect(entry.label).toBe(EN['convMenu.openSideChat']);
    expect(entry.disabled).toBe(true);
    expect(entry.tip).toBe('Runtime has no side-context primitive.');
  });

  it('"New Side Chat" starts a new one every time (no open/close toggle)', () => {
    const onOpen = vi.fn();
    const entry = item(menu({ sideChat: { disabled: false, onOpen } }), 'side-chat');
    expect(entry.disabled).toBe(false);
    entry.onSelect();
    entry.onSelect();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(entry.label).toBe(EN['convMenu.openSideChat']);
  });

  it('lists existing side chats as "Side chats (N) ›" with a submenu that reopens each', async () => {
    expect(menu({ sideChats: [] }).some(entry => entry.id === 'side-chats')).toBe(false);
    const reopen = vi.fn();
    const entries = menu({
      sideChat: { onOpen: () => {} },
      sideChats: [
        { id: 'sc-1', label: 'Chat1', onOpen: () => reopen('sc-1') },
        { id: 'sc-2', label: 'Chat2', onOpen: () => reopen('sc-2') },
      ],
    });
    const list = item(entries, 'side-chats');
    expect(list.label).toBe('Side chats (2)');
    expect(list.submenu?.map(entry => entry.kind === undefined || entry.kind === 'item' ? entry.label : null)).toEqual(['Chat1', 'Chat2']);

    // Through the real menu: resting on it opens the submenu; picking reopens.
    function Opener() {
      const open = useAnchoredMenu();
      return <button type="button" onClick={event => open(event.currentTarget, entries)}>menu</button>;
    }
    render(<LocaleProvider locale="en"><MenuProvider><Opener /></MenuProvider></LocaleProvider>);
    fireEvent.click(screen.getByText('menu'));
    expect(screen.queryByTestId('context-submenu')).toBeNull();
    fireEvent.pointerMove(screen.getByTestId('ctx-side-chats'));
    const submenu = await screen.findByTestId('context-submenu');
    expect(screen.getByTestId('ctx-side-chats')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(within(submenu).getByText('Chat2'));
    expect(reopen).toHaveBeenCalledWith('sc-2');
    expect(screen.queryByTestId('context-submenu')).toBeNull();
  });
});

// ─── Starting one ───────────────────────────────────────────────────────────

describe('startSideChat', () => {
  function Starter({ onStarted }: { onStarted: (id: string) => void }) {
    const dispatch = useOperationDispatch();
    return <button type="button" onClick={() => onStarted(startSideChat(dispatch, 's-parent').sidechatId)}>start</button>;
  }

  it('dispatches sidechat:create with a client-minted id, so the tab opens at once and fills when the record arrives', () => {
    const harness = makeHarness();
    let started = '';
    const view = render(
      <Providers harness={harness}>
        <Starter onStarted={id => { started = id; }} />
      </Providers>,
    );
    fireEvent.click(screen.getByText('start'));
    const creates = harness.transport.sentOfType('sidechat:create');
    expect(creates).toHaveLength(1);
    expect(started).toMatch(/^sc_/);
    expect(creates[0]).toMatchObject({ parent_session_id: 's-parent', sidechat_id: started });
    // The web never carries resumeRef/streamId.
    expect(JSON.stringify(harness.transport.sent)).not.toContain('resumeRef');

    // The tab, before the record exists: "creating".
    view.rerender(
      <Providers harness={harness}>
        <TabUnderTest sideChats={[]} sideChatId={started} />
      </Providers>,
    );
    expect(screen.getByTestId('sidechat-waiting')).toHaveTextContent(EN['sidechat.creating']!);
    // The record arrives (sidechat:created → read model): the conversation.
    view.rerender(
      <Providers harness={harness}>
        <TabUnderTest sideChats={[{ ...sideChat(started) }]} sideChatId={started} />
      </Providers>,
    );
    expect(screen.getByTestId(`sidechat-panel-${started}`)).toBeInTheDocument();
  });

  it('a failed create shows in the tab and as an error toast (nothing appears silently)', () => {
    const harness = makeHarness();
    let started = '';
    const view = render(
      <Providers harness={harness}>
        <Starter onStarted={id => { started = id; }} />
      </Providers>,
    );
    fireEvent.click(screen.getByText('start'));
    view.rerender(
      <Providers harness={harness}>
        <TabUnderTest sideChats={[]} sideChatId={started} />
      </Providers>,
    );
    act(() => harness.transport.settle(false, { code: 'SIDECHAT_UNSUPPORTED', message: 'nope' }));
    expect(screen.getByTestId('sidechat-waiting')).toHaveTextContent('nope');
    const errorToasts = getSnapshot().toasts.filter(toast => toast.kind === 'error');
    expect(errorToasts.map(toast => toast.message)).toContain('nope');
  });
});

// ─── The tab ────────────────────────────────────────────────────────────────

describe('SideChatTab', () => {
  it('says where it came from; the parent title focuses the parent', () => {
    const harness = makeHarness();
    const onOpenParent = vi.fn();
    renderDock(harness, { sideChats: [sideChat('sc-1')], onOpenParent });
    const from = screen.getByTestId('sidechat-from');
    // The one header of every page: its name, where it came from, and Delete at the far end.
    expect(from).toHaveClass('content-head');
    expect(within(from).getByRole('heading', { name: 'Side chat' })).toBeInTheDocument();
    expect(from).toHaveTextContent('Side chatfromParent session');
    expect(within(from).getByRole('button', { name: 'Delete side chat' })).toBeInTheDocument();
    fireEvent.click(within(from).getByTestId('sidechat-open-parent'));
    expect(onOpenParent).toHaveBeenCalledTimes(1);
    // No sub-tab row of its own: the workbench tab is the only strip.
    expect(document.querySelector('.sidechat-tabs')).toBeNull();
    expect(document.querySelector('[data-testid^="sidechat-chip-"]')).toBeNull();
  });

  it('success adds the surface: a record appearing in the read model renders the panel (reload path)', () => {
    const harness = makeHarness();
    const record = sideChat('sc-1');
    const view = renderDock(harness, { sideChats: [], sideChatId: 'sc-1' });
    expect(screen.queryByTestId('sidechat-panel-sc-1')).toBeNull();
    expect(screen.getByTestId('sidechat-waiting')).toHaveTextContent(EN['sidechat.gone']!);

    view.rerenderTab({ sideChats: [record] });
    expect(screen.getByTestId('sidechat-panel-sc-1')).toBeInTheDocument();
  });

  it('two Side Chats under one parent are two tabs with isolated transcripts', () => {
    const harness = makeHarness();
    const older = sideChat('sc-a');
    const newer = sideChat('sc-b');
    const items = {
      'sc-a': sideChatEventItems('sc-a'),
      'sc-b': [{
        kind: 'assistant' as const, id: 'm-b', text: 'answer from B', exec: 'codex' as const,
        ts: 1_700_000_000_001, turn: 1,
      }],
    };
    render(
      <Providers harness={harness}>
        <TabUnderTest sideChats={[older, newer]} items={items} sideChatId="sc-a" />
        <TabUnderTest sideChats={[older, newer]} items={items} sideChatId="sc-b" />
      </Providers>,
    );
    const tabA = screen.getByTestId('sidechat-tab-sc-a');
    const tabB = screen.getByTestId('sidechat-tab-sc-b');
    expect(within(tabA).getByText('side answer')).toBeInTheDocument();
    expect(within(tabA).queryByText('answer from B')).toBeNull();
    expect(within(tabB).getByText('answer from B')).toBeInTheDocument();
    expect(within(tabB).queryByText('side answer')).toBeNull();
    expect(within(tabA).getByTestId('sidechat-close-sc-a')).toBeInTheDocument();
    expect(within(tabB).getByTestId('sidechat-close-sc-b')).toBeInTheDocument();
  });

  it('renders tool / interaction / command / reasoning items through the shared pipeline', () => {
    const harness = makeHarness();
    const record = sideChat('sc-1');
    renderDock(harness, {
      sideChats: [record],
      items: { 'sc-1': sideChatEventItems('sc-1') },
    });
    // Assistant text, tool card, interaction (approval) card, command card,
    // reasoning row — all produced by the shared Transcript, unmodified.
    expect(screen.getByText('side answer')).toBeInTheDocument();
    expect(screen.getByText('Read')).toBeInTheDocument();
    expect(screen.getByText(/rm -rf \/tmp\/x/)).toBeInTheDocument();
    expect(screen.getByText('thinking it over')).toBeInTheDocument();
  });

  it('left at its end it stays there when its composer grows', () => {
    const { paint } = fakeResizeObserver();
    try {
      renderDock(makeHarness(), { sideChats: [sideChat('sc-1')] });
      const scroller = screen.getByTestId('sidechat-panel-sc-1').querySelector<HTMLElement>('.sidechat-scroll')!;
      const box = sized(scroller, { view: 300, width: 400, all: 900 });
      paint(scroller);
      scroller.scrollTop = 600;
      fireEvent.scroll(scroller);
      box.view = 240;
      paint(scroller);
      expect(scroller.scrollTop).toBe(660);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('scroll-follow pins the .sidechat-scroll container (no .main-scroll ancestor exists)', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
    try {
      const harness = makeHarness();
      const record = sideChat('sc-1');
      const first = {
        kind: 'assistant', id: 'm-1', text: 'first', exec: 'codex',
        ts: 1_700_000_000_000, turn: 1,
      } satisfies TranscriptItem;
      const view = renderDock(harness, { sideChats: [record], items: { 'sc-1': [first] } });

      const panel = screen.getByTestId('sidechat-panel-sc-1');
      const scroller = panel.querySelector('.sidechat-scroll') as HTMLElement;
      const transcriptEl = panel.querySelector('.transcript') as HTMLElement;
      expect(scroller).not.toBeNull();
      // Pinned to the bottom on mount — not the non-scrolling .transcript div.
      expect(scroller.scrollTop).toBe(1000);
      expect(transcriptEl.scrollTop).toBe(0);

      // A new item re-pins while at the bottom (jsdom fires no scroll event
      // for programmatic scrollTop, so the pin stays engaged).
      scroller.scrollTop = 0;
      view.rerenderTab({
        sideChats: [record],
        items: {
          'sc-1': [first, {
            kind: 'assistant', id: 'm-2', text: 'second', exec: 'codex',
            ts: 1_700_000_000_001, turn: 1,
          }],
        },
      });
      expect(scroller.scrollTop).toBe(1000);
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollHeight;
      delete (HTMLElement.prototype as Partial<HTMLElement>).clientHeight;
    }
  });

  it('keeps Working tool details inside Side Chat instead of replacing its owning panel', () => {
    const harness = makeHarness();
    const openParentPanel = vi.fn();
    const record = sideChat('sc-tool', 'open', 'running');
    const command = {
      kind: 'command' as const,
      id: 'cmd-sidechat',
      command: 'rg -n "Manifest" packages',
      cwd: '/workspace',
      status: 'running' as const,
      stdout: 'packages/host/src/manifest.ts:1\n',
      ts: 1_700_000_000_000,
      turn: 1,
    } satisfies TranscriptItem;
    const tool = {
      kind: 'tool' as const,
      id: 'tool-sidechat',
      name: 'Read',
      summary: '{"file_path":"packages/host/src/manifest.ts"}',
      output: 'export const manifest = {};',
      status: 'success' as const,
      ts: 1_700_000_000_001,
      turn: 1,
    } satisfies TranscriptItem;

    render(
      <Providers harness={harness}>
        <ChatPanelOpenContext.Provider value={openParentPanel}>
          <TabUnderTest sideChats={[record]} items={{ [record.id]: [command, tool] }} />
        </ChatPanelOpenContext.Provider>
      </Providers>,
    );

    const panel = screen.getByTestId(`sidechat-panel-${record.id}`);
    // The turn's work is one line; open it, then each row in place.
    fireEvent.click(within(panel).getByTestId('turn-work-bar'));
    fireEvent.click(within(within(panel).getByTestId('activity-fold')).getAllByRole('button')[0]!);
    fireEvent.click(within(panel).getByText(command.command));
    fireEvent.click(within(panel).getByText(tool.name));

    expect(openParentPanel).not.toHaveBeenCalled();
    expect(panel.querySelector('.trow-detail')).toHaveTextContent('packages/host/src/manifest.ts:1');
    expect(panel.querySelectorAll('.trow-detail')).toHaveLength(2);
    expect(panel.querySelectorAll('.trow-detail')[1]).toHaveTextContent('export const manifest = {};');
  });

  it('a running snapshot state blocks the composer with the honest busy copy (no queue)', () => {
    const harness = makeHarness();
    renderDock(harness, { sideChats: [sideChat('sc-1', 'open', 'running')] });
    act(() => harness.transport.settle(true)); // resume confirmed

    const textarea = screen.getByRole('textbox');
    expect(textarea).toHaveAttribute('contenteditable', 'false');
    expect(textarea).toHaveAttribute('aria-placeholder', EN['sidechat.turnRunning']);
  });

  it('reload recovery: an open record resumes once, recovering blocks sends, success enables the composer', () => {
    const harness = makeHarness();
    const record = sideChat('sc-1');
    const view = renderDock(harness, { sideChats: [record] });

    // First render of an unseen open record → exactly one sidechat:resume,
    // and the composer is replaced by the stable recovering state (no sends).
    expect(harness.transport.sentOfType('sidechat:resume')).toHaveLength(1);
    expect(harness.transport.sent[0]).toMatchObject({
      sidechat_id: 'sc-1',
      parent_session_id: 's-parent',
    });
    expect(screen.getByTestId('sidechat-recovering')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();

    // Re-renders never re-dispatch (page-lifetime mark).
    view.rerenderTab({ sideChats: [record] });
    expect(harness.transport.sentOfType('sidechat:resume')).toHaveLength(1);

    // Resume success → the composer appears and accepts input.
    act(() => harness.transport.settle(true));
    expect(screen.queryByTestId('sidechat-recovering')).toBeNull();
    const textarea = screen.getByRole('textbox');
    expect(textarea).toHaveAttribute('contenteditable', 'true');

    const panel = screen.getByTestId('sidechat-panel-sc-1');
    expect(within(panel).getByTestId('fixed-composer-model-chip')).toHaveTextContent('gpt-5.6-sol');
    expect(within(panel).getByTestId('fixed-composer-thinking-chip')).toHaveTextContent('High');
    expect(within(panel).queryByTestId('fixed-composer-fast-chip')).toBeNull();
    expect(within(panel).getByTestId('fixed-composer-approval-chip')).toHaveTextContent('Ask for approval');
    const bar = panel.querySelector('.composer-bar') as HTMLElement;
    // As in a session, without what a side chat can't do: no files, no translation.
    expect([...bar.querySelectorAll('[data-testid], [type="submit"]')].map(element => element.getAttribute('data-testid') ?? element.getAttribute('aria-label'))).toEqual([
      'composer-format',
      'fixed-composer-model-chip', 'fixed-composer-thinking-chip', 'fixed-composer-approval-chip',
      'Send',
    ]);
    expect(within(panel).queryByRole('button', { name: 'Screenshot' })).toBeNull();
  });

  it('advertised Turn-bound controls change only the Side Chat draft and ride the atomic send', () => {
    const harness = makeHarness();
    const record = {
      ...sideChat('sc-config'),
      turn_config: {
        model: 'gpt-5.6-sol',
        effort: 'high',
        fast: false,
        approval: 'ask',
      },
      turn_config_revision: 'turn-options-1',
      turn_config_options: [{
        id: 'model',
        displayName: 'Model',
        role: 'model' as const,
        binding: 'turn' as const,
        control: 'select' as const,
        required: true,
        defaultValue: 'gpt-5.6-sol',
        choices: [
          { value: 'gpt-5.6-sol', displayName: 'Sol' },
          { value: 'gpt-5.6-terra', displayName: 'Terra' },
        ],
      }, {
        id: 'effort',
        displayName: 'Thinking',
        role: 'effort' as const,
        binding: 'turn' as const,
        control: 'select' as const,
        required: true,
        defaultValue: 'high',
        choices: [
          { value: 'medium', displayName: 'Medium' },
          { value: 'high', displayName: 'High' },
        ],
      }, {
        id: 'fast',
        displayName: 'Fast',
        role: 'fast' as const,
        binding: 'turn' as const,
        control: 'boolean' as const,
        required: true,
        defaultValue: false,
      }, {
        id: 'approval',
        displayName: 'Approval',
        role: 'approval_mode' as const,
        binding: 'turn' as const,
        control: 'select' as const,
        required: true,
        defaultValue: 'ask',
        choices: [
          { value: 'ask', displayName: 'Ask' },
          { value: 'auto', displayName: 'Auto' },
        ],
      }],
    } satisfies SideChatInfo;
    renderDock(harness, { sideChats: [record] });
    act(() => harness.transport.settle(true)); // resume confirmed

    const panel = screen.getByTestId('sidechat-panel-sc-config');
    expect(within(panel).getByTestId('composer-model-chip')).toHaveTextContent('Sol');
    expect(within(panel).getByTestId('composer-thinking-chip')).toHaveTextContent('High');
    expect(within(panel).getByTestId('composer-fast-chip')).toHaveAttribute('aria-pressed', 'false');
    expect(within(panel).getByRole('button', { name: 'Ask for approval' })).toBeInTheDocument();

    fireEvent.click(within(panel).getByTestId('composer-model-chip'));
    fireEvent.click(screen.getByText('Terra'));
    expect(within(panel).getByTestId('composer-model-chip')).toHaveTextContent('Terra');
    expect(harness.transport.sentOfType('sidechat:set_turn_config').at(-1)).toMatchObject({
      sidechat_id: 'sc-config',
      option_id: 'model',
      value: 'gpt-5.6-terra',
    });

    const textarea = within(panel).getByRole('textbox');
    typeInlineComposer(textarea, 'configured turn');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(harness.transport.sentOfType('message:send').at(-1)).toMatchObject({
      session_id: 'sc-config',
      text: 'configured turn',
      turn_config: {
        model: 'gpt-5.6-terra',
        effort: 'high',
        fast: false,
        approval: 'ask',
      },
    });
    expect(PARENT.model).toBe('gpt-5.6-sol');
  });

  it('sends the ordered composer document so quoted context stays inline like main Chat', () => {
    const harness = makeHarness();
    const record = sideChat('sc-quote');
    const quote = {
      type: 'pastedText' as const,
      id: 'quote-1',
      text: 'selected answer',
      lineCount: 1,
      byteSize: 15,
      origin: 'selection' as const,
    };
    expect(injectComposerContextItems(record.id, [quote])).toBe(true);
    renderDock(harness, { sideChats: [record] });
    act(() => harness.transport.settle(true));

    const textarea = screen.getByRole('textbox');
    typeInlineComposer(textarea, 'follow up');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(harness.transport.sentOfType('message:send').at(-1)).toMatchObject({
      session_id: record.id,
      context_items: [quote],
      composer_document: {
        version: 1,
        segments: expect.arrayContaining([
          expect.objectContaining({
            type: 'reference',
            id: quote.id,
            referenceType: 'context',
          }),
        ]),
      },
    });
  });

  it('resume failure keeps the content and shows cannot-continue + a close entry (never a fake fresh Side Chat)', () => {
    const harness = makeHarness();
    const record = sideChat('sc-1');
    renderDock(harness, {
      sideChats: [record],
      items: { 'sc-1': sideChatEventItems('sc-1') },
    });
    act(() => harness.transport.settle(false, { code: 'SIDECHAT_UNAVAILABLE', message: 'gone' }));

    expect(screen.getByTestId('sidechat-cannot-continue')).toBeInTheDocument();
    expect(screen.getByTestId('sidechat-close-entry-sc-1')).toBeInTheDocument();
    // Transient content preserved for review.
    expect(screen.getByText('side answer')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('a record arriving unavailable renders cannot-continue directly and dispatches NO resume', () => {
    const harness = makeHarness();
    renderDock(harness, { sideChats: [sideChat('sc-1', 'unavailable', 'error')] });

    expect(harness.transport.sent).toHaveLength(0);
    expect(screen.getByTestId('sidechat-cannot-continue')).toBeInTheDocument();
    expect(screen.getByTestId('sidechat-close-entry-sc-1')).toBeInTheDocument();
  });

  it('close: confirm carries the 4 mandated clauses; cancel keeps everything; confirm → closing; success removes; failure keeps + retry', async () => {
    const harness = makeHarness();
    const record = sideChat('sc-1');
    const onClosed = vi.fn();
    renderDock(harness, { sideChats: [record], onClosed });
    act(() => harness.transport.settle(true)); // resume confirmed

    // 1) Open the close confirm — copy carries all four mandated clauses.
    fireEvent.click(screen.getByTestId('sidechat-close-sc-1'));
    const confirm = getSnapshot().confirms.at(-1)!;
    expect(confirm.danger).toBe(true);
    for (const key of [
      'sidechat.closeConfirm.deleted',
      'sidechat.closeConfirm.turnStopped',
      'sidechat.closeConfirm.sideEffects',
      'sidechat.closeConfirm.providerRecords',
    ]) {
      expect(confirm.message).toContain(EN[key]!);
    }
    // 2) Cancel: nothing dispatched, panel unchanged.
    await act(async () => resolveConfirm(confirm.id, false));
    expect(harness.transport.sentOfType('sidechat:close')).toHaveLength(0);
    expect(screen.getByTestId('sidechat-panel-sc-1')).toBeInTheDocument();

    // 3) Confirm: one sidechat:close, UI enters closing and never flips back.
    fireEvent.click(screen.getByTestId('sidechat-close-sc-1'));
    await act(async () => resolveConfirm(getSnapshot().confirms.at(-1)!.id, true));
    expect(harness.transport.sentOfType('sidechat:close')).toHaveLength(1);
    expect(screen.getByTestId('sidechat-closing')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('sidechat-close-sc-1')).toBeNull();

    // 4) Failure: closing state keeps an error + retry; nothing removed.
    act(() => harness.transport.settle(false, { code: 'IO', message: 'lost' }));
    expect(onClosed).not.toHaveBeenCalled();
    expect(screen.getByTestId('sidechat-closing')).toBeInTheDocument();
    expect(screen.getByText(EN['sidechat.closeFailed']!)).toBeInTheDocument();

    // 5) Retry continues the SAME confirmed close (idempotent Host-side,
    // §10.5.4); success removes via the authoritative callback.
    fireEvent.click(screen.getByTestId('sidechat-retry-close-sc-1'));
    expect(harness.transport.sentOfType('sidechat:close')).toHaveLength(2);
    act(() => harness.transport.settle(true));
    expect(onClosed).toHaveBeenCalledWith('sc-1');

    // 6) Nothing rendered or sent ever mentions the provider resume reference.
    expect(document.body.innerHTML).not.toContain('resumeRef');
    expect(JSON.stringify(harness.transport.sent)).not.toContain('resumeRef');
  });

  it('a record already closing renders the closing state with no way back to open', () => {
    const harness = makeHarness();
    renderDock(harness, { sideChats: [sideChat('sc-1', 'closing', 'stale')] });
    expect(screen.getByTestId('sidechat-closing')).toBeInTheDocument();
    expect(screen.queryByTestId('sidechat-close-sc-1')).toBeNull();
    expect(harness.transport.sent).toHaveLength(0);
  });

  it('sends via message:send on the Side Chat route (session_id = sidechat id)', () => {
    const harness = makeHarness();
    renderDock(harness, { sideChats: [sideChat('sc-1')] });
    act(() => harness.transport.settle(true)); // resume confirmed

    const textarea = screen.getByRole('textbox');
    typeInlineComposer(textarea, 'hello side chat');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const sends = harness.transport.sentOfType('message:send');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ session_id: 'sc-1', text: 'hello side chat' });
    // The parent's session id never leaves in a Side Chat send.
    expect(JSON.stringify(sends)).not.toContain('s-parent');
  });
});

// ─── Parent-session delete cascade (§10.5.4 + Host confirmed-ids contract) ──

describe('parent session delete confirm cascade', () => {
  const t = (key: string) => EN[key] ?? key;

  function renderTopbar(sideChats: SideChatInfo[]) {
    const ops = { dispatch: vi.fn() };
    const hook = renderHook(() => useTopbarModel({
      mode: 'sessions',
      activeTaskId: null,
      activeSubtaskId: null,
      activeSession: PARENT,
      activeWorkspace: null,
      activeWorktreeName: null,
      workingTrees: [],
      refreshWorkingTrees: () => {},
      wtView: null,
      setWtView: () => {},
      viewedWorkingTreeId: () => null,
      activeSessionRecovering: false,
      activeSessionSideChats: sideChats,
      onAssignSessionTask: () => {},
      ops: ops as never,
      t,
    }));
    return { hook, ops };
  }

  it('lists the still-open Side Chats AND passes their ids as confirmed_sidechat_ids (Host requirement)', async () => {
    const { hook, ops } = renderTopbar([sideChat('sc-1'), sideChat('sc-2')]);
    act(() => { void hook.result.current.sessionMenu!.onDelete!(); });

    const confirm = getSnapshot().confirms.at(-1)!;
    expect(confirm.message).toContain('Chat1');
    expect(confirm.message).toContain('Chat2');
    expect(confirm.message).toContain('permanently closed');

    await act(async () => resolveConfirm(confirm.id, true));
    expect(ops.dispatch).toHaveBeenCalledWith('session.delete', {
      sessionId: 's-parent',
      confirmedSidechatIds: ['sc-1', 'sc-2'],
    });
  });

  it('no Side Chats → the confirm keeps its original copy and the delete carries no sidechat ids', async () => {
    const { hook, ops } = renderTopbar([]);
    act(() => { void hook.result.current.sessionMenu!.onDelete!(); });

    const confirm = getSnapshot().confirms.at(-1)!;
    expect(confirm.message).not.toContain('Side chat');
    expect(confirm.message).toContain(EN['coding.session.deleteConfirmSuffix']!);
    await act(async () => resolveConfirm(confirm.id, true));
    expect(ops.dispatch).toHaveBeenCalledWith('session.delete', { sessionId: 's-parent' });
  });
});
