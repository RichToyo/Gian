/**
 * S10 · Bot configuration and memory navigation (PRD §5.5; M5.7–9, M5.11).
 * History by day, a structured Memory browser whose journal and notes files
 * open as themselves (not MEMORY.md), the Gear sheet as the one place for a
 * bot's run settings, and the Primary Agent switch: a next-turn preview,
 * applied only through a Host that can (M5.H2, mocked here).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { PaTaskSummary } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';

vi.mock('../src/bots/bots-store.js', () => ({
  useBotActivity: () => null,
  useBotAgentName: (id: string | null) => (id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : null),
  useBotAgents: () => [
    { id: 'claude', name: 'Claude Code', canRunBots: 'yes' },
    { id: 'codex', name: 'Codex', canRunBots: 'yes' },
    { id: 'plain', name: 'Plain CLI', canRunBots: 'no' },
  ],
  useBotHistory: () => [],
  putBot: vi.fn(),
  refreshBot: vi.fn(async () => {}),
  refreshBots: vi.fn(async () => {}),
  refreshBotActivity: vi.fn(async () => {}),
}));

const { LocaleProvider } = await import('../src/i18n/index.js');
const { ContextMenuProvider } = await import('../src/components/ContextMenu.js');
const { BotPaneHistory, BotPaneMemory } = await import('../src/botsv8/BotPaneMemory.js');
const { historyDays, memoryTree } = await import('../src/botsv8/bot-history.js');
const { AgentSwitch } = await import('../src/botsv8/GearRuntime.js');
const { GearSheet } = await import('../src/botsv8/GearSheet.js');
const { EditBotInstructionsDialog } = await import('../src/assistants/AssistantDialogs.js');
const { __resetBotConfigForTest, configureBotConfigApi, createMockBotConfigApi } = await import('../src/botsv8/bot-config-api.js');
const { mockFetch } = await import('./setup.js');
const { __resetFeedback, getSnapshot } = await import('../src/feedback.js');

const inApp = (node: ReactNode) => <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;

const NOW = new Date(2026, 11, 10, 15, 0).getTime();
const HOUR = 3_600_000;
function task(id: string, finishedAt: number, extra: Partial<PaTaskSummary> = {}): PaTaskSummary {
  return {
    id, botId: 'b1', title: `Task ${id}`, goal: '', state: 'done', startedAt: finishedAt - HOUR, updatedAt: finishedAt, finishedAt,
    startedBy: 'owner', currentStep: null, workers: { active: 0, total: 0 }, openAsks: 0, outcome: null, historySessionId: null, ...extra,
  };
}

const bot = {
  id: 'b1', name: 'Dev Bot', instructions: 'Ship carefully.', agentId: 'claude', modelId: null, effort: null, createdAt: 1,
  sessionId: null, workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null,
  activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
} as unknown as BotView;

beforeEach(() => { __resetBotConfigForTest(); __resetFeedback(); });
afterEach(() => { vi.useRealTimers(); });

describe('History by day (M5.7)', () => {
  it('groups finished work under Today, Yesterday and the date, newest first', () => {
    const days = historyDays([
      task('old', NOW - 3 * 24 * HOUR), task('a', NOW - 2 * HOUR), task('y', NOW - 20 * HOUR), task('b', NOW - HOUR),
    ], NOW);
    expect(days.map(day => day.label.kind)).toEqual(['today', 'yesterday', 'date']);
    expect(days[0]!.tasks.map(item => item.id)).toEqual(['b', 'a']);
  });

  it('says where each came from, how it ended and opens a past job chat', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const onOpenSession = vi.fn();
    render(inApp(<BotPaneHistory onOpenSession={onOpenSession} done={[
      task('t1', NOW - HOUR, { title: 'Bump Playwright', workers: { active: 0, total: 1 }, historySessionId: 'old-chat' }),
      task('t2', NOW - 22 * HOUR, { title: 'Upgrade Node', state: 'failed', startedBy: 'automation' }),
    ]} />));
    expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Yesterday' })).toBeInTheDocument();
    expect(screen.getByTestId('history-task-t1')).toHaveTextContent('From you · 1 Worker');
    expect(screen.getByTestId('history-task-t2')).toHaveTextContent('Failed · Automation');
    fireEvent.click(screen.getByTestId('history-task-t1'));
    expect(onOpenSession).toHaveBeenCalledWith('old-chat');
  });
});

describe('Memory browser (M5.7)', () => {
  it('sorts the folder into MEMORY.md, journal days newest first, and notes', () => {
    expect(memoryTree(['notes/b.md', 'journal/2026-12-09.md', 'MEMORY.md', 'journal/2026-12-10.md', 'notes/a.md'])).toEqual({
      core: 'MEMORY.md', journal: ['journal/2026-12-10.md', 'journal/2026-12-09.md'], notes: ['notes/a.md', 'notes/b.md'], other: [],
    });
  });

  it('previews MEMORY.md and opens each journal and notes file as itself', async () => {
    mockFetch(async input => {
      const url = String(input);
      if (url === '/api/pa/bots/b1/memory') {
        return new Response(JSON.stringify({ dir: '/m', files: ['MEMORY.md', 'journal/2026-12-09.md', 'journal/2026-12-10.md', 'notes/webkit.md']
          .map(path => ({ path, size: 10, modifiedAt: 1 })) }));
      }
      if (url.startsWith('/api/pa/bots/b1/memory/file')) return new Response(JSON.stringify({ path: 'MEMORY.md', content: '# Dev Bot\n- Owns releases.', modifiedAt: 1 }));
      return new Response('{}', { status: 404 });
    });
    const onOpen = vi.fn();
    render(inApp(<BotPaneMemory botId="b1" updatedAt={1} onOpen={onOpen} />));
    await waitFor(() => expect(screen.getByTestId('memory-core')).toHaveTextContent('- Owns releases.'));
    const journal = screen.getByTestId('memory-folder-journal');
    expect(within(journal).getAllByRole('button').slice(1).map(button => button.textContent)).toEqual(['2026-12-10.md', '2026-12-09.md']);
    fireEvent.click(screen.getByTestId('memory-file:journal/2026-12-10.md'));
    fireEvent.click(screen.getByTestId('memory-file:notes/webkit.md'));
    fireEvent.click(screen.getByTestId('memory-file:MEMORY.md'));
    expect(onOpen.mock.calls.map(call => call[0])).toEqual(['journal/2026-12-10.md', 'notes/webkit.md', 'MEMORY.md']);
    fireEvent.click(within(journal).getAllByRole('button')[0]!);
    expect(screen.queryByTestId('memory-file:journal/2026-12-10.md')).toBeNull();
  });
});

describe('Primary Agent switch (M5.9, Q22)', () => {
  it('previews a next-turn switch and keeps Apply off on a Host that cannot switch (M5.H2)', () => {
    render(inApp(<AgentSwitch bot={bot} />));
    fireEvent.click(screen.getByTestId('gear-agent-toggle'));
    expect(screen.getByTestId('gear-agent-claude')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('gear-agent-claude')).toHaveTextContent('Current');
    expect(screen.getByTestId('gear-agent-plain')).toBeDisabled();
    fireEvent.click(screen.getByTestId('gear-agent-codex'));
    expect(screen.getByTestId('gear-agent-note')).toHaveTextContent(
      'Starts a new Codex session on Dev Bot’s next turn, after the current one. Memory, conversation history and automations stay; Claude Code’s native context doesn’t carry over.',
    );
    expect(screen.getByTestId('gear-agent-gated')).toBeInTheDocument();
    expect(screen.getByTestId('gear-agent-apply')).toBeDisabled();
  });

  it('applies through a Host that can, and shows the switch as pending for the next turn', async () => {
    const api = createMockBotConfigApi();
    configureBotConfigApi(api);
    render(inApp(<AgentSwitch bot={bot} />));
    fireEvent.click(screen.getByTestId('gear-agent-toggle'));
    fireEvent.click(screen.getByTestId('gear-agent-codex'));
    expect(screen.queryByTestId('gear-agent-gated')).toBeNull();
    fireEvent.click(screen.getByTestId('gear-agent-apply'));
    await waitFor(() => expect(screen.getByTestId('gear-agent-pending')).toHaveTextContent('Next turn: Codex'));
    expect(api.switched).toEqual([{ botId: 'b1', agentId: 'codex' }]);
  });

  it('reports a refused switch and changes nothing', async () => {
    configureBotConfigApi(createMockBotConfigApi({ fail: true }));
    render(inApp(<AgentSwitch bot={bot} />));
    fireEvent.click(screen.getByTestId('gear-agent-toggle'));
    fireEvent.click(screen.getByTestId('gear-agent-codex'));
    fireEvent.click(screen.getByTestId('gear-agent-apply'));
    await waitFor(() => expect(getSnapshot().toasts.at(-1)).toMatchObject({ kind: 'error', message: 'The Host refused the switch.' }));
    expect(screen.queryByTestId('gear-agent-pending')).toBeNull();
  });
});

describe('Gear is the one place for run settings (M5.8)', () => {
  const gear = (extra: Partial<BotView> = {}) => render(inApp(
    <GearSheet bot={{ ...bot, ...extra } as BotView} workspaceName="acme-web" onEditInstructions={vi.fn()}
               onOpenConnectors={vi.fn()} onDelete={vi.fn()} />,
  ));

  it('holds the Agent switch, Model / Thinking / Approval, Workspace and channel access', () => {
    mockFetch(async () => new Response('{}', { status: 404 }));
    gear({ allowExternalChannels: false } as Partial<BotView>);
    const runs = screen.getByTestId('gear-runs');
    expect(within(runs).getByTestId('gear-agent')).toBeInTheDocument();
    expect(within(runs).getByTestId('bot-settings-model')).toBeDisabled();
    expect(within(runs).getByTestId('bot-settings-note')).toHaveTextContent('Available once the bot has started its conversation.');
    expect(within(runs).getByTestId('gear-workspace')).toHaveTextContent('acme-web');
    expect(within(runs).getByTestId('bot-external-channels')).toBeInTheDocument();
  });

  it('shows channel access only while the Host reports it', () => {
    mockFetch(async () => new Response('{}', { status: 404 }));
    gear();
    expect(screen.queryByTestId('bot-external-channels')).toBeNull();
  });

  it('renders an interactive Workspace selector that dispatches PATCH /api/pa/bots/:id and shows toast feedback', async () => {
    const patches: Array<{ url: string; method: string; body: unknown }> = [];
    mockFetch(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/pa/bots/b1' && method === 'PATCH') {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        patches.push({ url, method, body });
        return new Response(JSON.stringify({ bot: { ...bot, workspaceId: body.workspaceId } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    render(inApp(
      <GearSheet
        bot={bot}
        workspaceName={null}
        workspaces={[{ id: 'ws-1', name: 'acme-web' }, { id: 'ws-2', name: 'api-core' }]}
        onEditInstructions={vi.fn()}
        onOpenConnectors={vi.fn()}
        onDelete={vi.fn()}
      />,
    ));
    const select = screen.getByTestId('gear-workspace-select') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(Array.from(select.options).map(o => o.textContent)).toEqual(['Bot home', 'acme-web', 'api-core']);
    fireEvent.change(select, { target: { value: 'ws-2' } });
    await waitFor(() => expect(patches).toEqual([{ url: '/api/pa/bots/b1', method: 'PATCH', body: { workspaceId: 'ws-2' } }]));
    await waitFor(() => expect(getSnapshot().toasts.at(-1)).toMatchObject({ kind: 'success' }));
    expect(select.value).toBe('ws-2');

    // Clearing back to Bot home sends workspaceId: null
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ url: '/api/pa/bots/b1', method: 'PATCH', body: { workspaceId: null } });
  });

  it('leaves only the instructions in Edit instructions, pointing at Gear', () => {
    render(inApp(<EditBotInstructionsDialog bot={{ id: 'b1', name: 'Dev Bot', instructions: 'x', sessionId: 's1' }} onClose={vi.fn()} onSaved={vi.fn()} />));
    expect(screen.getByRole('dialog', { name: 'Instructions for Dev Bot' })).toBeInTheDocument();
    expect(screen.queryByTestId('bot-settings-runtime')).toBeNull();
    expect(screen.getByTestId('bot-instructions-gear-note')).toBeInTheDocument();
  });
});
