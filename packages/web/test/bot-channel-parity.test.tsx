/**
 * Channel parity with the flat bot view (0.7.3 phase 2 regressions):
 * conversation Find (Cmd/Ctrl+F) works over the channel and the thread
 * pane, and a bot message keeps its collapsed tool and reasoning history.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EventEnvelope, FindMatch, Session } from '@gian/shared';
import { findLiteralRanges, projectSearchText } from '@gian/shared';
import { backgroundScene, channelScene, threadScenes } from '@gian/shared/bot-channel-fixtures';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';

// jsdom lacks the CSS Custom Highlight API.
class FakeHighlight {
  ranges: Range[];
  constructor(...ranges: Range[]) { this.ranges = ranges; }
}
const highlights = new Map<string, FakeHighlight>();
Object.defineProperty(globalThis, 'Highlight', { configurable: true, value: FakeHighlight });
Object.defineProperty(globalThis, 'CSS', {
  configurable: true,
  value: { highlights, escape: (value: string) => value.replace(/"/g, '\\"') },
});
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const bot = {
  id: 'release-captain', name: 'Release captain', instructions: '', agentId: 'agent-codex', modelId: null, effort: null,
  createdAt: 0, sessionId: 'session-bot', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
};

// The Host links each message to the transcript message it projects.
const MORNING = { turnId: 'turn-2', turn: 2, messageId: '2:assistant:morning-text' };
const REQUEST = { turnId: 'turn-3', turn: 3, messageId: '3:user:call-3' };
const SAFARI = { turnId: 'turn-4', turn: 4, messageId: '4:assistant:safari-text' };

function scenes() {
  const channel = structuredClone(channelScene);
  if (!host.linked) return { channel, thread: structuredClone(threadScenes.morning!) };
  for (const row of channel.items) {
    if (row.id === 'morning') Object.assign(row, { source: MORNING });
    if (row.id === 'request') Object.assign(row, { source: REQUEST });
  }
  const thread = structuredClone(threadScenes.morning!);
  Object.assign(thread.root, { source: MORNING });
  for (const row of thread.items) if (row.id === 'reply-7') Object.assign(row, { source: SAFARI });
  return { channel, thread };
}

// Turn 2 is in the loaded transcript; turn 4 only arrives through the
// Host's bounded context window.
const items: TranscriptItem[] = [
  { kind: 'user', id: 'call-1', text: 'Morning check', exec: 'codex', ts: 1_000, turn: 2 } as TranscriptItem,
  { kind: 'reasoning', id: 'r-2', text: 'Weighing the Safari risk', variant: 'full', ts: 1_100, turn: 2 } as TranscriptItem,
  { kind: 'command', id: 'cmd-2', command: 'pnpm checkout:smoke', status: 'success', stdout: 'ok', ts: 1_200, turn: 2 } as TranscriptItem,
  { kind: 'assistant', id: 'morning-text', text: channelScene.items[0]!.kind === 'message' ? channelScene.items[0]!.text : '', exec: 'codex', ts: 1_300, turn: 2 } as TranscriptItem,
  { kind: 'turn-end', id: 'end-2', text: '', ts: 1_400, turn: 2, outcome: 'worked', turn_id: 'turn-2' } as TranscriptItem,
];

function envelope(turn: number, ts: number, callId: string, rest: Partial<EventEnvelope>): EventEnvelope {
  return { session_id: 'session-bot', turn, ts, call_id: callId, event: 'event', data: {}, ...rest } as EventEnvelope;
}
const turn4Context = {
  session: { id: 'session-bot', name: null, archived: 0, read_only: false, workspace_id: null, task_id: null, projection: 'search-context' },
  events: [
    envelope(4, 4_000, 'c-start', { event: 'turn.started', display: { type: 'state.turn-started', data: { turnId: 'turn-4' } } as never }),
    envelope(4, 4_100, 'c-think', { display: { type: 'activity.reasoning', data: { itemId: 'r-4', text: 'Checking which browsers ran', delta: false, kind: 'full' } } as never }),
    envelope(4, 4_200, 'c-cmd', { display: { type: 'activity.command', data: { itemId: 'cmd-4', command: 'pnpm safari:smoke', stdout: 'passed', status: 'success' } } as never }),
    envelope(4, 4_300, 'c-msg', { display: { type: 'message', data: { itemId: 'safari-text', text: 'Safari on macOS.', delta: false } } as never }),
    envelope(4, 4_400, 'c-end', { event: 'turn.completed', display: { type: 'state.turn-completed', data: { turnId: 'turn-4', status: 'completed' } } as never }),
  ],
  history_complete: true,
  window: { turn_id: 'turn-4', turn: 4, before: 2, after: 2, from_turn: 2, to_turn: 6 },
};

function match(id: string, target: typeof MORNING, kind: 'user' | 'assistant', text: string, query: string): FindMatch {
  const range = findLiteralRanges(projectSearchText(text), query)[0]!;
  return {
    id, document_id: `doc-${id}`, range, snippet: text,
    target: {
      type: 'session', session_id: 'session-bot', turn_id: target.turnId, turn: target.turn,
      message_id: target.messageId, message_kind: kind, text_revision: 'a'.repeat(64), archived: false,
    },
  };
}

const host = vi.hoisted(() => ({ reads: [] as string[], linked: true }));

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

function answer(path: string): unknown {
  const { channel, thread } = scenes();
  if (path === '/api/pa/bots') return { bots: [bot], agents: [], enabled: true };
  if (path === '/api/pa/jobs') return { jobs: [] };
  if (path === '/api/pa/bots/release-captain') return { bot, capabilities: { channelVersion: 1 } };
  if (path.startsWith('/api/pa/bots/release-captain/channel/locate')) {
    const params = new URL(path, 'http://host').searchParams;
    return params.get('messageId') === SAFARI.messageId ? { version: 1, entryId: 'reply-7', rootId: 'morning' } : null;
  }
  if (path.startsWith('/api/pa/bots/release-captain/channel')) return channel;
  if (path.startsWith('/api/pa/bots/release-captain/threads/morning')) return thread;
  if (path.startsWith('/api/pa/bots/release-captain/background')) return structuredClone(backgroundScene);
  if (path.startsWith('/api/sessions/session-bot/context')) {
    return new URL(path, 'http://host').searchParams.get('turn_id') === 'turn-4' ? turn4Context : null;
  }
  if (path.startsWith('/api/sessions/session-bot/find')) {
    const q = new URL(path, 'http://host').searchParams.get('q');
    if (q !== 'Safari') return null;
    const matches = [
      match('m-request', REQUEST, 'user', 'Please double-check checkout on Safari.', 'Safari'),
      match('m-thread', SAFARI, 'assistant', 'Safari on macOS.', 'Safari'),
    ];
    return {
      matches, next_cursor: null, query_revision: 'qr', total: 2, total_complete: true,
      coverage: { state: 'ready', complete: true, indexed: 10, pending: 0 },
    };
  }
  return null;
}

function renderBot() {
  const noop = vi.fn();
  const session: Session = sessionContractFixture({ id: 'session-bot', status: 'done' });
  render(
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

function activeHighlightIn(element: HTMLElement): boolean {
  const active = highlights.get('gian-find-active');
  return !!active?.ranges.some(range => element.contains(range.startContainer));
}

describe('bot channel parity with the flat view', () => {
  beforeEach(() => {
    localStorage.clear();
    highlights.clear();
    host.reads = [];
    host.linked = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      host.reads.push(path);
      const body = answer(path);
      return body === null
        ? new Response('{"error":"not_found"}', { status: 404, headers: { 'Content-Type': 'application/json' } })
        : new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
  });

  it('opens conversation Find with Cmd+F in channel mode, as in the flat view', async () => {
    host.linked = false;
    renderBot();
    const user = userEvent.setup();
    await within(await screen.findByTestId('bot-channel')).findByText('Please double-check checkout on Safari.');
    await user.keyboard('{Meta>}f{/Meta}');
    const find = await screen.findByTestId('conversation-find');
    expect(within(find).getByRole('textbox')).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('conversation-find')).toBeNull());
  });

  it('highlights a channel row through the Host match', async () => {
    renderBot();
    const user = userEvent.setup();
    const channel = await screen.findByTestId('bot-channel');
    await within(channel).findByText('Please double-check checkout on Safari.');
    await user.keyboard('{Meta>}f{/Meta}');
    const find = await screen.findByTestId('conversation-find');
    await user.type(within(find).getByRole('textbox'), 'Safari');
    await waitFor(() => expect(activeHighlightIn(screen.getByTestId('row-request'))).toBe(true));
    expect(within(find).getByText(/1\s*\/\s*2|1 of 2/)).toBeInTheDocument();
  });

  it('steps into a thread reply: the thread pane opens at the match and Find highlights it there', async () => {
    renderBot();
    const user = userEvent.setup();
    await screen.findByTestId('bot-channel');
    await within(screen.getByTestId('bot-channel')).findByText('Please double-check checkout on Safari.');
    await user.keyboard('{Meta>}f{/Meta}');
    const find = await screen.findByTestId('conversation-find');
    await user.type(within(find).getByRole('textbox'), 'Safari');
    await waitFor(() => expect(activeHighlightIn(screen.getByTestId('row-request'))).toBe(true));
    await user.keyboard('{Enter}');
    const pane = await screen.findByTestId('thread-pane');
    await waitFor(() => expect(activeHighlightIn(within(pane).getByTestId('row-reply-7'))).toBe(true));
    expect(host.reads.some(path => path.includes('/channel/locate'))).toBe(true);
    // Find stays open and usable from the thread pane's composer too.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('conversation-find')).toBeNull());
    await user.click(within(pane).getByRole('textbox', { name: 'Reply…' }));
    await user.keyboard('{Meta>}f{/Meta}');
    expect(await screen.findByTestId('conversation-find')).toBeInTheDocument();
  });

  it('keeps a bot message\'s tool and reasoning history, collapsed, under its channel row', async () => {
    renderBot();
    const user = userEvent.setup();
    const channel = await screen.findByTestId('bot-channel');
    const row = await within(channel).findByTestId('row-morning');
    const fold = await within(row).findByRole('button', { name: /^Worked for/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(within(row).queryByText('pnpm checkout:smoke')).toBeNull();
    await user.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(within(row).getByTestId('turn-work-preview')).toHaveTextContent(/pnpm checkout:smoke|Ran a command|command/i));
    expect(within(row).getByTestId('turn-work-preview')).toHaveTextContent(/Thought|reasoning|Weighing/i);
    // Owner messages carry no activity fold.
    expect(within(within(channel).getByTestId('row-request')).queryByRole('button', { name: /^Worked for/ })).toBeNull();
  });

  it('keeps a thread reply\'s history in the thread, loaded from the Host when the turn is not in view', async () => {
    renderBot();
    const user = userEvent.setup();
    await screen.findByTestId('bot-channel');
    await user.click(await screen.findByTestId('thread-link-morning'));
    const pane = await screen.findByTestId('thread-pane');
    const reply = await within(pane).findByTestId('row-reply-7');
    const fold = await within(reply).findByRole('button', { name: /^Worked for/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(host.reads.some(path => path.startsWith('/api/sessions/session-bot/context') && path.includes('turn_id=turn-4'))).toBe(true);
    await user.click(fold);
    await waitFor(() => expect(within(reply).getByTestId('turn-work-preview')).toHaveTextContent(/safari:smoke|command/i));
  });
});
