/**
 * What stands beside a conversation (v0.8.5): a session's Status, Files and
 * Git, a bot's Tasks, Plugins, Memory and Settings, a bot's Worker. All of
 * them in the one right pane of the page, opened from the tabs under its name.
 * Then Preview's own ⌘W.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView, Session } from '@gian/shared';
import type { BotDetail, BotView } from '../src/bots/bots-client.js';
import { MenuProvider } from '../src/ui/index.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { PreviewPanel } from '../src/panels8/PreviewPanel.js';
import { __resetPreviewForTests, openPreview, updatePreview } from '../src/panels8/preview-model.js';
import {
  __resetSessionSidesForTests,
  SessionFrame,
  setSessionSide,
} from '../src/panels8/SessionSide.js';
import { paneWidthKey } from '../src/components/pane-resize.js';
import { setBotSide } from '../src/botsv8/bot-side.js';
import { setBotWorker } from '../src/botsv8/bot-worker.js';
import { renderWithOperations } from './operation-test-utils.js';

function inApp(node: React.ReactNode) {
  return <LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider>;
}

beforeEach(() => {
  localStorage.clear();
  __resetSessionSidesForTests();
  __resetPreviewForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The page's width: what the form of the right pane goes by. */
let width = 1200;
const widen = (px: number) => act(() => { width = px; window.dispatchEvent(new Event('resize')); });
beforeEach(() => {
  width = 1200;
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('right-pane-host') ? width : 0; });
});

describe('a session: Chat, Status, Files and Git', () => {
  const session = { id: 's1', name: 'Tidy the importer', executor: 'codex' } as Session;
  function SessionHarness({ id = 's1', git = true, files = true, beside = false }: { id?: string; git?: boolean; files?: boolean; beside?: boolean }) {
    return inApp(
      <SessionFrame
        session={{ ...session, id }}
        beside={beside}
        root="/repo/app"
        branchLine="main"
        filesAvailable={files}
        gitAvailable={git}
        renderStatus={() => <div data-testid="status-content">Plan &amp; Subagents</div>}
        renderFiles={() => <div data-testid="files-content">Workspace tree</div>}
        renderGitDiff={() => <div data-testid="git-diff-content">Changed files</div>}
        renderGitHistory={() => <div data-testid="git-history-content">Commit log</div>}
      >
        <textarea data-testid="session-chat" />
      </SessionFrame>,
    );
  }
  const tab = (key: string) => screen.getByTestId(`session-side-tab-${key}`);
  const pressed = () => screen.getAllByRole('button', { pressed: true }).map(button => button.textContent);

  it('has them in one row under its name, the conversation first', () => {
    render(<SessionHarness />);
    const row = screen.getByTestId('session-side-tabs');
    expect(row).toHaveClass('content-tabs');
    expect(within(row).getAllByRole('button').map(button => button.textContent)).toEqual(['Chat', 'Status', 'Files', 'Git']);
    expect(pressed()).toEqual(['Chat']);
    expect(screen.getByTestId('chat-head').nextElementSibling).toBe(row);
    expect(document.querySelector('.right-pane')).toBeNull();
  });

  it('opens each beside the conversation, which stays; the open one again, or Chat, closes it', async () => {
    const user = userEvent.setup();
    render(<SessionHarness />);
    const chat = screen.getByTestId('session-chat');

    await user.click(tab('status'));
    expect(pressed()).toEqual(['Status']);
    expect(screen.getByTestId('session-side-status-panel')).toHaveAttribute('data-form', 'beside');
    expect(screen.getByTestId('session-side-title')).toHaveTextContent('Status');
    expect(screen.getByTestId('status-content')).toBeInTheDocument();

    await user.click(tab('file'));
    expect(screen.getByTestId('files-content')).toBeInTheDocument();
    expect(screen.queryByTestId('status-content')).toBeNull();
    expect(document.querySelectorAll('.right-pane')).toHaveLength(1);

    await user.click(tab('file'));
    expect(document.querySelector('.right-pane')).toBeNull();
    await user.click(tab('git'));
    await user.click(tab('chat'));
    expect(document.querySelector('.right-pane')).toBeNull();
    expect(pressed()).toEqual(['Chat']);
    // The same one, not a new one: what somebody types there is never lost.
    expect(screen.getByTestId('session-chat')).toBe(chat);
  });

  it('Git has Diff and History, and stays on the one it was on', async () => {
    const user = userEvent.setup();
    render(<SessionHarness />);
    await user.click(tab('git'));
    expect(screen.getByTestId('git-diff-content')).toBeInTheDocument();
    await user.click(screen.getByTestId('session-git-tab-history'));
    expect(screen.getByTestId('git-history-content')).toBeInTheDocument();
    expect(screen.queryByTestId('git-diff-content')).toBeNull();
    await user.click(screen.getByTestId('session-side-close'));
    await user.click(tab('git'));
    expect(screen.getByTestId('git-history-content')).toBeInTheDocument();
  });

  it('what is not there is grey and says why', async () => {
    render(<SessionHarness id="s3" git={false} files={false} />);
    expect(tab('git')).toBeDisabled();
    expect(tab('git')).toHaveAttribute('data-tip', 'Not a Git repository');
    expect(tab('file')).toBeDisabled();
    expect(tab('file').dataset.tip).toBeTruthy();
    expect(tab('status')).toBeEnabled();
  });

  it('Escape closes it, also from the box beside it; not when somebody took the key', async () => {
    const user = userEvent.setup();
    render(<SessionHarness />);
    await user.click(tab('status'));
    const taken = (event: Event) => event.preventDefault();
    document.addEventListener('keydown', taken, { once: true });
    fireEvent.keyDown(screen.getByTestId('session-chat'), { key: 'Escape' });
    // The Escape that drops a word of an input method, as Chromium and as Safari say it.
    fireEvent.keyDown(screen.getByTestId('session-chat'), { key: 'Escape', isComposing: true });
    fireEvent.keyDown(screen.getByTestId('session-chat'), { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('status-content')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('session-chat'), { key: 'Escape' });
    expect(screen.queryByTestId('status-content')).toBeNull();
  });

  it('on a narrow page it covers the conversation, on a narrower one the page, and Back leads to it', async () => {
    const user = userEvent.setup();
    render(<SessionHarness />);
    await user.click(tab('status'));
    const column = screen.getByTestId('session-chat').closest('.cv-col')!;
    expect(column).not.toHaveAttribute('inert');
    widen(600);
    expect(screen.getByTestId('session-side-status-panel')).toHaveAttribute('data-form', 'over');
    expect(column).toHaveAttribute('inert');
    expect(screen.getByTestId('session-side-tabs')).not.toHaveAttribute('inert');
    widen(390);
    expect(screen.getByTestId('session-side-status-panel')).toHaveAttribute('data-form', 'page');
    expect(screen.getByTestId('session-side-tabs')).toHaveAttribute('inert');
    expect(screen.getByTestId('chat-head')).toHaveAttribute('inert');
    await user.click(screen.getByRole('button', { name: 'Back to the chat' }));
    expect(document.querySelector('.right-pane')).toBeNull();
    expect(column).not.toHaveAttribute('inert');
    expect(screen.getByTestId('chat-head')).not.toHaveAttribute('inert');
  });

  it('beside a bot it has no header of its own: that pane says its name', () => {
    render(<SessionHarness beside />);
    expect(screen.queryByTestId('chat-head')).toBeNull();
    expect(screen.getByTestId('session-side-tabs')).toBeInTheDocument();
  });

  it('keeps the width somebody gave it, under the name it always had', async () => {
    localStorage.setItem(paneWidthKey('panel-side-session'), '420');
    setSessionSide('s1', 'file');
    render(<SessionHarness />);
    const grip = screen.getByRole('separator');
    expect(grip).toHaveAttribute('aria-valuenow', '420');
    fireEvent.keyDown(grip, { key: 'ArrowLeft' });
    expect(localStorage.getItem(paneWidthKey('panel-side-session'))).toBe('436');
  });
});

describe('PreviewPanel Cmd+W closes active preview tab and collapses when last closes', () => {
  it('closes the active preview tab on Meta+W and calls onEmptied on the final tab', async () => {
    const onEmptied = vi.fn();
    updatePreview(s => openPreview(s, { kind: 'file', workingTreeId: 'wt:1', path: 'a.ts' }, { pin: true }));
    updatePreview(s => openPreview(s, { kind: 'file', workingTreeId: 'wt:1', path: 'b.ts' }, { pin: true }));

    render(inApp(
      <PreviewPanel
        face={tab => ({ title: tab.ref.kind === 'file' ? tab.ref.path : tab.id, icon: null })}
        render={tab => <div data-testid={`body-${tab.id}`}>{tab.id}</div>}
        onEmptied={onEmptied}
      />,
    ));

    const panel = screen.getByTestId('panel2-preview');
    expect(screen.getByTestId('preview-tab-file:wt:1:b.ts')).toBeInTheDocument();
    expect(screen.getByTestId('preview-tab-file:wt:1:a.ts')).toBeInTheDocument();

    // First Cmd+W closes active tab (b.ts); a.ts remains and onEmptied is not called.
    fireEvent.keyDown(panel, { key: 'w', metaKey: true });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('preview-tab-file:wt:1:b.ts')).toBeNull();
    expect(screen.getByTestId('preview-tab-file:wt:1:a.ts')).toBeInTheDocument();
    expect(onEmptied).not.toHaveBeenCalled();

    // Second Cmd+W closes final tab (a.ts) and calls onEmptied.
    fireEvent.keyDown(panel, { key: 'w', metaKey: true });
    await act(async () => { await Promise.resolve(); });
    expect(onEmptied).toHaveBeenCalledTimes(1);
  });
});

describe('a bot: Messages, Tasks, Sessions, Plugins, Memory and Settings', () => {
  const activity = (needsYou: PaBotActivityView['needsYou'] = []) => ({
    botId: 'b1', activity: 'idle', counts: { working: 0, needsYou: needsYou.length, watching: 2 }, needsYou, working: [],
    watching: [
      { kind: 'automation', id: 'a1', title: 'Daily Digest', detail: 'Every day at 09:00', status: 'active', lastFiredAt: null, nextRunAt: null },
      { kind: 'connector', id: 'c1', title: 'GitHub Webhook', detail: 'Record only', status: 'active', lastFiredAt: null, nextRunAt: null },
    ],
    done: [], memoryUpdatedAt: null, context: null,
  }) as unknown as PaBotActivityView;
  const bot = {
    id: 'b1', name: 'Ops Bot', instructions: '', agentId: 'cc', modelId: null, effort: null, createdAt: 1,
    sessionId: 's1', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
    pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
  } as unknown as BotView;
  const worker = { id: 'w1', sessionId: 'worker-1', title: 'Tidy the importer', status: 'active', agentId: 'cc', jobId: null, createdAt: 1, updatedAt: 1 };
  const detail = { bot, workItems: [], workers: [worker], followups: [], asks: [], interactions: [], events: [], automations: [], history: [] } as unknown as BotDetail;
  const actions = { openDm: vi.fn(), openMemory: vi.fn(), openSession: vi.fn(), editInstructions: vi.fn(), pause: vi.fn(), delete: vi.fn() };
  const tab = (key: string) => screen.getByTestId(`bot-side-tab-${key}`);

  async function mount(over: { waiting?: number; needsYou?: PaBotActivityView['needsYou']; bot?: Partial<BotView> } = {}) {
    const { BotPage } = await import('../src/botsv8/BotPage.js');
    const botsStore = await import('../src/bots/bots-store.js');
    vi.spyOn(botsStore, 'useBotActivity').mockReturnValue(activity(over.needsYou));
    setBotWorker('b1', null);
    setBotSide('b1', null);
    return renderWithOperations(inApp(
      <BotPage bot={{ ...bot, ...over.bot }} detail={detail} workspaceName={null} activity={<textarea data-testid="bot-chat" />} actions={actions}
               renderWorker={id => <div data-testid="worker-chat">{id}</div>} {...(over.waiting === undefined ? {} : { waiting: over.waiting })} />,
    ));
  }

  it('has them in one row under its name, and each opens beside its conversation', async () => {
    const user = userEvent.setup();
    await mount();
    const row = screen.getByTestId('bot-side-tabs');
    expect(screen.getByTestId('bot-head').nextElementSibling).toBe(row);
    expect(within(row).getAllByRole('button').map(button => button.textContent)).toEqual(['Messages', 'Tasks', 'Sessions', 'Plugins', 'Memory', 'Settings']);
    expect(tab('messages')).toHaveAttribute('aria-pressed', 'true');

    await user.click(tab('plugin'));
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Plugins');
    expect(screen.getByTestId('botpane-connectors')).toHaveTextContent('GitHub Webhook');
    expect(screen.getByTestId('botpane-automations')).toHaveTextContent('Daily Digest');
    await user.click(tab('settings'));
    expect(screen.getByTestId('bot-side')).toContainElement(screen.getByTestId('gear-sheet'));
    expect(screen.queryByTestId('botpane')).toBeNull();
    expect(document.querySelectorAll('.right-pane')).toHaveLength(1);
    await user.click(tab('settings'));
    expect(screen.queryByTestId('bot-side')).toBeNull();
    expect(screen.getByTestId('bot-chat')).toBeInTheDocument();
  });

  it('what waits for the owner is amber on Tasks and beside its name', async () => {
    await mount({ waiting: 2 });
    expect(screen.getByTestId('bot-side-tab-task-needs')).toHaveTextContent('2');
    expect(screen.getByTestId('bot-head-status')).toHaveTextContent('Needs you');
  });

  it('a paused bot says so there', async () => {
    await mount({ bot: { pausedAt: 5 } as Partial<BotView> });
    expect(screen.getByTestId('bot-head-status')).toHaveTextContent('Paused');
  });

  it('a Worker opens in the same pane, beside its bot, with the way to a tab and back to where it was opened from', async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(tab('task'));
    act(() => setBotWorker('b1', 'worker-1'));
    const pane = screen.getByTestId('bot-worker');
    expect(within(pane).getByTestId('bot-worker-title')).toHaveTextContent('Tidy the importer');
    expect(within(pane).getByTestId('bot-worker-status')).toHaveTextContent('Running');
    expect(within(pane).getByTestId('worker-chat')).toHaveTextContent('worker-1');
    expect(document.querySelectorAll('.right-pane')).toHaveLength(1);
    expect(screen.getByTestId('bot-chat')).toBeInTheDocument();
    await user.click(within(pane).getByRole('button', { name: 'Open in a tab' }));
    expect(actions.openSession).toHaveBeenCalledWith('worker-1');

    await user.click(within(pane).getByRole('button', { name: 'Back to Tasks' }));
    expect(screen.queryByTestId('bot-worker')).toBeNull();
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Tasks');
    // And with a Worker over it, its tab leads back too, and only then closes.
    act(() => setBotWorker('b1', 'worker-1'));
    await user.click(tab('task'));
    expect(screen.getByTestId('bot-side-title')).toHaveTextContent('Tasks');
    await user.click(tab('task'));
    expect(document.querySelector('.right-pane')).toBeNull();
  });

  it('Close closes the Worker and what it was opened from', async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(tab('task'));
    act(() => setBotWorker('b1', 'worker-1'));
    await user.click(screen.getByTestId('bot-worker-close'));
    expect(document.querySelector('.right-pane')).toBeNull();
    expect(tab('messages')).toHaveAttribute('aria-pressed', 'true');
  });

  it('its menu has its settings, its memory, its DM, and shows and hides the pane', async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByTestId('bot-title-menu'));
    await user.click(screen.getByRole('menuitem', { name: 'Show bot sidebar' }));
    expect(screen.getByTestId('bot-side')).toBeInTheDocument();
    await user.click(screen.getByTestId('bot-title-menu'));
    await user.click(screen.getByRole('menuitem', { name: 'Hide bot sidebar' }));
    expect(screen.queryByTestId('bot-side')).toBeNull();
  });
});
