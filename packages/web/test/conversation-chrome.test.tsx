/**
 * Conversation chrome (0.7.0 IDE shell, M2): the conversation menu, the
 * message and Worker-line right-click menus, Markdown export, and the
 * transcript wiring that opens a Worker beside its bot.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Session, Workspace } from '@gian/shared';
import { describe, expect, it, vi } from 'vitest';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionDirectoryContext } from '../src/presentation/session-directory.js';
import type { TranscriptItem } from '../src/types.js';
import { SessionMain } from '../src/views/SessionMain.js';
import { messageMenuEntries, workerLineMenuEntries } from '../src/views/transcript-menu.js';
import { conversationMenuEntries } from '../src/workbench/conversation-menu.js';
import { conversationMarkdown, markdownFileName } from '../src/workbench/export-markdown.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { mockFetch } from './setup.js';

vi.mock('../src/api.js', () => {
  const never = () => new Promise<never>(() => {});
  return {
    loadChanged: never,
    loadProxyModels: never,
    loadProxyCapabilities: async () => ({ capabilities: {} }),
    loadSlashCommands: never,
    loadSessionSlashCommands: never,
    loadNativeConfig: never,
    loadAgents: async () => [],
  };
});

const botActivity = vi.hoisted(() => ({ current: 'working', seenAt: null as number | null }));

/** The bots API: one bot whose conversation is `bot-2`. */
function installBots() {
  mockFetch(async input => {
    const url = String(input);
    const bot = {
      id: 'bot-1', name: 'Lead', instructions: '', agentId: 'agent-1', modelId: null, effort: null, createdAt: 1,
      sessionId: 'bot-2', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
      pausedAt: null, deletedAt: null, activity: botActivity.current, unseenMessages: 0, activeWorkers: 0,
      openAsks: 0, openWorkItems: 0,
    };
    if (url === '/api/pa/bots') return new Response(JSON.stringify({ bots: [bot], agents: [] }));
    if (url === '/api/pa/bots/bot-1') {
      return new Response(JSON.stringify({
        bot, workItems: [], workers: [], followups: [], asks: [], interactions: [], automations: [], history: [],
        events: botActivity.seenAt === null ? [] : [{
          id: 'ev-1', botId: 'bot-1', jobId: null, source: 'user', kind: 'message', key: 'k', payload: { text: 'x' },
          wake: true, state: 'delivered', error: null, createdAt: botActivity.seenAt - 1000, seenAt: botActivity.seenAt, delivery: 'seen',
        }],
      }));
    }
    return new Response('{}', { status: 404 });
  });
}

const t = (key: string) => EN[key] ?? key;

function labels(entries: ReturnType<typeof conversationMenuEntries>): string[] {
  return entries.map(entry => entry.kind === 'separator' ? '—' : entry.label);
}

describe('conversation menu', () => {
  it('lists Rename, Fork, side chat, Pin Summary beside, Move to task, Export, Copy name, Mark as unread and Archive', () => {
    const entries = conversationMenuEntries({
      onRename: vi.fn(),
      onCopyName: vi.fn(),
      onAssignTask: vi.fn(),
      onMarkUnread: vi.fn(),
      forkHead: { disabled: false, onFork: vi.fn() },
    }, {
      otherSide: 'left',
      sideChat: { open: false, onToggle: vi.fn() },
      onPinSummary: vi.fn(),
      onExport: vi.fn(),
      onArchive: vi.fn(),
    }, t);
    expect(labels(entries)).toEqual([
      'Rename', EN['fork.title'], 'Open side chat', 'Pin Summary in left pane', EN['path.menu.assignTask'],
      '—', 'Export as Markdown', EN['path.menu.copyName'], EN['path.menu.markUnread'], '—', EN['coding.session.archive'],
    ]);
  });

  it("gives a bot's conversation the bot's menu: instructions, memory, pause and delete instead of fork, move and export", () => {
    const bot = { paused: false, onEditInstructions: vi.fn(), onEditLook: vi.fn(), onOpenMemory: vi.fn(), onTogglePause: vi.fn(), onDelete: vi.fn() };
    const entries = conversationMenuEntries({
      onRename: vi.fn(),
      onAssignTask: vi.fn(),
      forkHead: { disabled: false, onFork: vi.fn() },
    }, {
      otherSide: 'right',
      sideChat: { open: false, onToggle: vi.fn() },
      onPinSummary: vi.fn(),
      onExport: vi.fn(),
      onCopyLink: vi.fn(),
      onArchive: vi.fn(),
      bot,
    }, t);
    expect(labels(entries)).toEqual([
      'Rename', 'Edit instructions', 'Icon and colour…', 'Open memory', '—', 'Open side chat', 'Pin Activity in right pane',
      '—', 'Copy link', '—', 'Pause bot', EN['coding.session.archive'], 'Delete bot…',
    ]);
    const pick = (id: string) => {
      const entry = entries.find(candidate => candidate.id === id);
      if (!entry || entry.kind === 'separator' || entry.kind === 'header') throw new Error(id);
      entry.onSelect();
    };
    pick('bot-memory');
    pick('bot-pause');
    pick('bot-delete');
    expect(bot.onOpenMemory).toHaveBeenCalled();
    expect(bot.onTogglePause).toHaveBeenCalled();
    expect(bot.onDelete).toHaveBeenCalled();
    const paused = conversationMenuEntries(null, { otherSide: 'right', bot: { ...bot, paused: true } }, t);
    expect(labels(paused)).toContain('Resume bot');
  });

  it('greys Fork with its reason and offers a background conversation what does not need it active', () => {
    const greyed = conversationMenuEntries({
      onRename: vi.fn(),
      forkHead: { disabled: true, title: 'Not supported by this Agent', onFork: vi.fn() },
    }, { otherSide: 'right' }, t);
    const fork = greyed.find(entry => entry.id === 'fork');
    expect(fork && fork.kind !== 'separator' && fork.kind !== 'header' && fork.disabled).toBe(true);
    expect(fork && 'title' in fork ? fork.title : null).toBe('Not supported by this Agent');
    const background = conversationMenuEntries(null, {
      otherSide: 'right', onPinSummary: vi.fn(), onArchive: vi.fn(),
    }, t);
    expect(labels(background).filter(label => label !== '—')).toEqual([
      'Pin Summary in right pane', EN['coding.session.archive'],
    ]);
  });
});

describe('message and Worker-line menus', () => {
  it('builds Copy, Quote in reply, Fork from here, Translate and Ask in a side chat', () => {
    const onCopy = vi.fn();
    const entries = messageMenuEntries({
      text: 'hello',
      onCopy,
      onQuote: vi.fn(),
      fork: { enabled: false, reason: EN['messageMenu.forkUnavailable'], run: vi.fn() },
      translate: { enabled: true, label: 'Translate to Japanese', run: vi.fn() },
      sideChat: { enabled: true, run: vi.fn() },
    }, t);
    expect(labels(entries)).toEqual(['Copy', 'Quote in reply', 'Fork from here', 'Translate to Japanese', 'Ask in a side chat']);
    const copy = entries[0]!;
    if (copy.kind === 'separator' || copy.kind === 'header') throw new Error('copy');
    copy.onSelect();
    expect(onCopy).toHaveBeenCalledWith('hello');
    const fork = entries[2]!;
    expect(fork.kind !== 'separator' && fork.kind !== 'header' && fork.disabled).toBe(true);
  });

  it('drops Quote on a read-only conversation', () => {
    const entries = messageMenuEntries({
      text: 'x', onCopy: vi.fn(), onQuote: null, fork: null, translate: null, sideChat: null,
    }, t);
    expect(labels(entries)).toEqual(['Copy']);
  });

  it('names the pane a Worker opens in', () => {
    const entries = workerLineMenuEntries({ title: 'Fix flaky test', side: 'left', onOpenBeside: vi.fn(), onOpenHere: vi.fn() }, t);
    expect(labels(entries)).toEqual(['Fix flaky test', 'Open in left pane', 'Open as tab']);
  });
});

describe('Markdown export', () => {
  it('keeps the title and the messages, and leaves tool activity out', () => {
    const items = [
      { kind: 'user', id: 'u1', text: 'Fix the loop', exec: 'codex', ts: 1, turn: 1 },
      { kind: 'status', id: 's1', text: 'Ran a command', ts: 2, turn: 1 },
      { kind: 'assistant', id: 'a1', text: 'Done.', exec: 'codex', ts: 3, turn: 1 },
    ] as TranscriptItem[];
    expect(conversationMarkdown({ name: 'Login loop', agentName: 'Codex' }, items, { untitled: 'Untitled', you: 'You', agent: 'Agent' }))
      .toBe('# Login loop\n\n**You**\n\nFix the loop\n\n**Codex**\n\nDone.\n');
    expect(markdownFileName('a/b: c?', 'Untitled')).toBe('a b c.md');
    expect(markdownFileName(null, 'Untitled')).toBe('Untitled.md');
  });
});

const workspace: Workspace = {
  id: 'workspace-contract', name: 'Contract workspace', path: '/tmp/contract-workspace',
  sort_order: 0, hidden: 0, pinned: 0, created_at: '2026-08-08T00:00:00.000Z', updated_at: '2026-08-08T00:00:00.000Z',
};

function renderMain(
  items: TranscriptItem[],
  directory: { open: (id: string) => void; openHere?: (id: string) => void },
  sessionId = 'bot-chat',
) {
  const session = sessionContractFixture({ id: sessionId, name: 'Lead bot' }) as Session;
  const noop = () => {};
  render(
    <LocaleProvider locale="en">
      <ContextMenuProvider>
        <SessionDirectoryContext.Provider value={{
          find: id => (id === 'worker-1' ? { ...session, id, name: 'Fix flaky relay test' } as Session : undefined),
          open: directory.open,
          openHere: directory.openHere,
          otherSide: 'left',
        }}>
          <SessionMain
            session={session} workspace={workspace} items={items} hydrated pending={false} queue={[]}
            onSend={noop} onSendSkill={noop} onStop={noop} onApprove={noop}
            onQueueAdd={noop} onQueueRemove={noop} onQueueUpdate={noop} onQueueClear={noop} onQueueSendNow={noop}
            onSteer={noop} onSetMode={noop} onSetModel={noop} onSetEffort={noop} onSetServiceTier={noop}
            onSetNativeConfig={noop} onShowLastTurnChanges={noop}
          />
        </SessionDirectoryContext.Provider>
      </ContextMenuProvider>
    </LocaleProvider>,
  );
}

describe('transcript wiring', () => {
  it('opens a Worker beside its bot on click, and offers both panes on right-click', () => {
    const open = vi.fn();
    const openHere = vi.fn();
    renderMain([
      { kind: 'status', id: 'w-line', text: 'Fix flaky relay test reported progress', ts: 1, turn: 1, tag: 'Worker', targetSessionId: 'worker-1' },
    ] as TranscriptItem[], { open, openHere });
    const line = document.querySelector<HTMLElement>('[data-target-session="worker-1"]')!;
    expect(line).toHaveClass('has-target');
    fireEvent.click(line);
    expect(open).toHaveBeenCalledWith('worker-1');
    fireEvent.contextMenu(line);
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Fix flaky relay test');
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Open as tab/ }));
    expect(openHere).toHaveBeenCalledWith('worker-1');
  });

  it('opens the message menu on a right-click on a message', () => {
    renderMain([
      { kind: 'user', id: 'u1', text: 'Please check the relay', exec: 'codex', ts: 1, turn: 1 },
    ] as TranscriptItem[], { open: vi.fn() });
    const message = document.querySelector<HTMLElement>('[data-transcript-source-id]')!;
    fireEvent.contextMenu(message);
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem').map(item => item.textContent);
    expect(items).toEqual(expect.arrayContaining(['Copy', 'Quote in reply', 'Ask in a side chat']));
  });

  it('puts the context ring + % on the left and Translate first on the right of the composer row, and nothing under it', () => {
    renderMain([], { open: vi.fn() });
    const bar = document.querySelector('.composer-bar')!;
    const children = Array.from(bar.children);
    const index = (element: Element | null) => children.indexOf(element!);
    const ring = bar.querySelector('.context-usage-anchor');
    const spacer = bar.querySelector('.spacer');
    const translate = bar.querySelector('[data-testid="composer-translate"]');
    expect(ring).not.toBeNull();
    expect(translate).not.toBeNull();
    expect(screen.queryByTestId('chat-env')).toBeNull();
    // LEFT … context ring | RIGHT Translate, mode, +, Send.
    expect(index(ring)).toBeLessThan(index(spacer));
    expect(index(translate)).toBe(index(spacer) + 1);
    expect(index(translate)).toBeLessThan(index(bar.querySelector('[aria-label="Add context"]')));
    expect(children.at(-1)).toHaveAttribute('aria-label', 'Send');
    expect(bar.querySelector('.cmp-control-sep')).toBeNull();
  });
});

describe('a bot chat feels like IM', () => {
  const sent = [
    { kind: 'user', id: 'u1', text: 'Can you get #231 green?', exec: 'codex', ts: Date.parse('2026-12-04T14:02:00'), turn: 1 },
  ] as TranscriptItem[];

  it('says "Working on it…" under the owner\'s last message while the bot works', async () => {
    botActivity.current = 'working';
    botActivity.seenAt = null;
    installBots();
    renderMain(sent, { open: vi.fn() }, 'bot-2');
    const status = await screen.findByTestId('bot-message-status');
    expect(status).toHaveTextContent('Working on it…');
    // The composer stays usable while the bot works.
    expect(document.querySelector('.composer-bar')).not.toBeNull();
  });

  it('says "Seen" with the time the bot picked the message up', async () => {
    botActivity.current = 'idle';
    botActivity.seenAt = Date.parse('2026-12-04T14:02:30');
    installBots();
    renderMain([
      ...sent,
      { kind: 'assistant', id: 'a1', text: 'On it.', exec: 'codex', ts: Date.parse('2026-12-04T14:03:00'), turn: 1 },
    ] as TranscriptItem[], { open: vi.fn() }, 'bot-2');
    const status = await screen.findByTestId('bot-message-status');
    expect(status.textContent).toMatch(/^Seen 14:02/);
  });

  it('shows nothing under messages in an ordinary chat', () => {
    renderMain(sent, { open: vi.fn() });
    expect(screen.queryByTestId('bot-message-status')).toBeNull();
  });
});
