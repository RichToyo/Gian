import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { EventEnvelope, Session } from '@gian/shared';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { __resetBotsStoreForTests, putBot } from '../src/bots/bots-store.js';
import {
  __resetBotWorkersForTest,
  setBotWorker,
  useBotWorker,
} from '../src/botsv8/bot-worker.js';
import { BotPage } from '../src/botsv8/BotPage.js';
import { useTranscriptHydration } from '../src/controllers/use-transcript-hydration.js';
import type { PlanLifecycleState } from '../src/transcript/apply.js';
import type { TranscriptItem } from '../src/types.js';
import { SessionMain } from '../src/views/SessionMain.js';
import { loadSession } from '../src/api.js';

vi.mock('../src/operations/use-operations.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/operations/use-operations.js')>(),
  useOperationDispatch: () => vi.fn(),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeWorkerEvents(sessionId: string): EventEnvelope[] {
  return [
    {
      session_id: sessionId,
      turn: 1,
      call_id: 'user-1',
      event: 'user_message',
      ts: 1_766_221_200_000,
      data: { text: 'Investigate flaky worker transcript hydration' },
    },
    {
      session_id: sessionId,
      turn: 1,
      call_id: 'cmd-1',
      event: 'command_execution',
      ts: 1_766_221_205_000,
      data: {
        command: 'pnpm --filter @gian/web test',
        status: 'completed',
        exitCode: 0,
        output: 'All tests passed',
      },
    },
    {
      session_id: sessionId,
      turn: 1,
      call_id: 'msg-1',
      event: 'assistant_text',
      ts: 1_766_221_210_000,
      data: { text: 'Root cause fixed: worker session now hydrates and streams.' },
    },
  ];
}

const BOT = {
  id: 'bot-dev',
  name: 'Dev Bot',
  workspaceId: 'ws-1',
  agentId: 'agent-1',
  sessionId: 'sess-bot',
  pausedAt: null,
  createdAt: '2026-12-20T08:00:00.000Z',
  updatedAt: '2026-12-20T08:00:00.000Z',
  needsYou: 0,
  activeWorkers: 1,
  openTasks: 1,
  activity: 'working',
};

describe('Bot worker session view hydration and read-only composer UX', () => {
  const originalFetch = globalThis.fetch;
  let fetchEventsCalls: string[] = [];
  let workerSessionsById = new Map<string, Session>();
  let needsYou: unknown[] = [];
  let requests: EventEnvelope[] = [];

  beforeEach(() => {
    fetchEventsCalls = [];
    workerSessionsById = new Map();
    needsYou = [];
    requests = [];
    __resetBotsStoreForTests();
    __resetBotWorkersForTest();
    putBot(BOT);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(raw, 'http://localhost').pathname;

      const eventsMatch = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
      if (eventsMatch) {
        const sid = decodeURIComponent(eventsMatch[1]!);
        fetchEventsCalls.push(sid);
        return jsonResponse({ events: [...makeWorkerEvents(sid), ...requests], hasMore: false, nextCursor: null });
      }
      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (sessionMatch) {
        const sid = decodeURIComponent(sessionMatch[1]!);
        const found = workerSessionsById.get(sid);
        return found ? jsonResponse(found) : jsonResponse({ error: 'not found' }, 404);
      }
      if (path === '/api/pa/bots') return jsonResponse({ bots: [BOT] });
      if (path === `/api/pa/bots/${BOT.id}/activity` && needsYou.length > 0) {
        return jsonResponse({
          botId: BOT.id, activity: 'idle', counts: { working: 0, needsYou: needsYou.length, watching: 0 },
          needsYou, working: [], watching: [], done: [], memoryUpdatedAt: null, context: null,
        });
      }
      if (path === `/api/pa/bots/${BOT.id}/detail`) {
        return jsonResponse({
          bot: BOT,
          workItems: [],
          workers: [],
          asks: [],
          followups: [],
          events: [],
          automations: [],
          connectors: [],
        });
      }
      if (path === '/api/agents') return jsonResponse([]);
      if (path.endsWith('/translation')) {
        return jsonResponse({ enabled: false, ready: true });
      }
      if (path.includes('/proxy/') && path.endsWith('/models')) return jsonResponse({ models: [] });
      if (path.includes('/proxy/') && path.endsWith('/capabilities')) return jsonResponse({});
      if (path.includes('/slash')) return jsonResponse({ commands: [] });
      return jsonResponse({});
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    __resetBotsStoreForTests();
    __resetBotWorkersForTest();
  });

  it('loads archived worker sessions via loadSession without error', async () => {
    const archivedWorker = sessionContractFixture({
      id: 'sess-worker-archived',
      status: 'done',
      archived: 1,
      type: 'subtask',
      created_by_session_id: BOT.sessionId,
      created_by_actor_kind: 'internal_session',
    });
    workerSessionsById.set(archivedWorker.id, archivedWorker);

    const loaded = await loadSession(archivedWorker.id);
    expect(loaded?.id).toBe('sess-worker-archived');
    expect(loaded?.archived).toBe(1);
    expect(await loadSession('missing-session')).toBeNull();
  });

  function BotWorkerHarness({ workerSession }: { workerSession: Session }) {
    const open = useBotWorker(BOT.id);
    const [itemsBySession, setItemsBySession] = useState<Record<string, TranscriptItem[]>>({});
    const [, setPlanStateBySession] = useState<Record<string, PlanLifecycleState>>({});
    // Both are on screen: the bot's conversation and the Worker beside it.
    const backgroundSessionIds = open ? [BOT.sessionId, open] : [BOT.sessionId];
    const botSession = sessionContractFixture({ id: BOT.sessionId, status: 'done' });
    const sessions = [botSession, workerSession];

    const { historyBySession } = useTranscriptHydration({
      activeSessionId: null,
      backgroundSessionIds,
      connectionReady: true,
      sessions,
      itemsBySession,
      setItemsBySession,
      setPlanStateBySession,
    });

    return (
      <LocaleProvider>
        <BotPage
          bot={BOT}
          detail={{
            bot: BOT,
            workItems: [],
            workers: [{
              id: 'assign-1',
              sessionId: workerSession.id,
              jobId: 'job-1',
              title: 'Fix worker transcript',
              status: workerSession.status === 'running' ? 'active' : 'completed',
              createdAt: '2026-12-20T09:00:00.000Z',
              updatedAt: '2026-12-20T09:01:00.000Z',
            }],
            asks: [],
            followups: [],
            events: [],
            automations: [],
            connectors: [],
          }}
          workspaceName="Gian-Dev"
          activity={<div data-testid="bot-main-stream">Bot activity stream</div>}
          renderWorker={sessionId => {
            const target = sessions.find(candidate => candidate.id === sessionId)!;
            return (
              <SessionMain
                session={target}
                workspace={null}
                items={itemsBySession[target.id] ?? []}
                hydrated={historyBySession[target.id]?.phase === 'page' || historyBySession[target.id]?.phase === 'complete'}
                history={historyBySession[target.id]}
                pending={target.status === 'running'}
                queue={[]}
                onSend={() => undefined}
                onSendSkill={() => undefined}
                onStop={() => undefined}
                onApprove={() => undefined}
                onQueueAdd={() => undefined}
                onQueueRemove={() => undefined}
                onQueueUpdate={() => undefined}
                onQueueClear={() => undefined}
                onQueueSendNow={() => undefined}
                onSteer={() => undefined}
                onSetMode={() => undefined}
                onSetModel={() => undefined}
                onSetEffort={() => undefined}
                onOpenFile={() => undefined}
                onOpenRelativeFile={() => undefined}
                onOpenDiff={() => undefined}
                onOpenPlan={() => undefined}
                onOpenChat={() => undefined}
                fileRehype={null}
                onShowLastTurnChanges={() => undefined}
              />
            );
          }}
          actions={{
            openDm: () => undefined,
            openMemory: () => undefined,
            openSession: () => undefined,
            editInstructions: () => undefined,
            pause: () => undefined,
            delete: () => undefined,
          }}
        />
      </LocaleProvider>
    );
  }

  it('hydrates and renders full transcript with a greyed-out read-only composer for a running worker', async () => {
    const runningWorker = sessionContractFixture({
      id: 'sess-worker-running',
      name: 'Fix worker transcript',
      status: 'running',
      type: 'subtask',
      created_by_session_id: BOT.sessionId,
      created_by_actor_kind: 'internal_session',
    });

    render(<BotWorkerHarness workerSession={runningWorker} />);

    act(() => {
      setBotWorker(BOT.id, runningWorker.id);
    });

    await waitFor(() => {
      expect(fetchEventsCalls).toContain(runningWorker.id);
    });

    const workerPane = screen.getByTestId('bot-worker');
    expect(await within(workerPane).findByText('Investigate flaky worker transcript hydration')).toBeInTheDocument();
    expect(await within(workerPane).findByText('Root cause fixed: worker session now hydrates and streams.')).toBeInTheDocument();
    // Its bot gave it the task: its face and name stand over the bubble, which is not the owner's. And the Worker answers.
    const [task, answer] = within(workerPane).getAllByRole('article');
    expect([...task!.querySelector('.cv-from-bot')!.children].map(part => part.textContent)).toEqual(['D', 'Dev Bot']);
    expect(task).toHaveAttribute('data-shown', 'true');
    expect(answer).toHaveAttribute('data-author', 'agent');
    expect(answer).not.toHaveTextContent('Dev Bot');

    const composerWrap = within(workerPane).getByTestId('worker-readonly');
    expect(composerWrap).toHaveAttribute('data-readonly', 'true');
    expect(composerWrap).toHaveClass('is-readonly');
    expect(composerWrap).toHaveTextContent('Read-only worker session — managed by Dev Bot');

    // Even while running, the read-only composer keeps Send disabled and does not show an active Stop button.
    const sendButton = within(composerWrap).getByRole('button', { name: 'Send' });
    expect(sendButton).toBeDisabled();
    expect(within(composerWrap).queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('only a request that waits for the owner can be answered in a Worker’s chat', async () => {
    const waiting = (id: string, turn: number): EventEnvelope => ({
      session_id: 'sess-worker-running', turn, call_id: `call-${id}`, event: 'approval_requested', ts: 1_766_221_220_000,
      data: { approvalId: id, category: 'command', title: `Run ${id}`, subject: `./${id}.sh`, risk: 'medium' },
    });
    requests = [waiting('for-owner', 1), waiting('for-assistant', 1), waiting('other-worker', 1)];
    const item = (interactionId: string, kind: string, sessionId = 'sess-worker-running') => ({
      kind, id: `need-${interactionId}`, title: interactionId, detail: '', options: [], at: 1, taskId: null, sessionId, interactionId,
    });
    needsYou = [item('for-owner', 'approval'), item('for-assistant', 'ask'), item('other-worker', 'approval', 'another-session')];
    const worker = sessionContractFixture({ id: 'sess-worker-running', status: 'awaiting_approval', type: 'subtask',
      created_by_session_id: BOT.sessionId, created_by_actor_kind: 'internal_session' });
    render(<BotWorkerHarness workerSession={worker} />);
    act(() => { setBotWorker(BOT.id, worker.id); });

    const card = (id: string) => document.querySelector<HTMLElement>(`[data-transcript-interaction-id="${id}"]`)!;
    await waitFor(() => expect(within(card('for-owner')).getByRole('button', { name: /allow|approve/i })).toBeEnabled());
    expect(card('for-owner')).not.toHaveTextContent('read-only');
    for (const id of ['for-assistant', 'other-worker']) {
      expect(within(card(id)).queryAllByRole('button').filter(button => !(button as HTMLButtonElement).disabled)).toEqual([]);
    }
  });

  it('hydrates and renders full transcript with a greyed-out read-only composer for a completed/failed worker', async () => {
    const failedWorker = sessionContractFixture({
      id: 'sess-worker-failed',
      name: 'Completed worker',
      status: 'error',
      archived: 1,
      type: 'subtask',
      created_by_session_id: BOT.sessionId,
      created_by_actor_kind: 'internal_session',
    });

    render(<BotWorkerHarness workerSession={failedWorker} />);

    act(() => {
      setBotWorker(BOT.id, failedWorker.id);
    });

    await waitFor(() => {
      expect(fetchEventsCalls).toContain(failedWorker.id);
    });

    const workerPane = screen.getByTestId('bot-worker');
    expect(await within(workerPane).findByText('Investigate flaky worker transcript hydration')).toBeInTheDocument();
    expect(await within(workerPane).findByText('Root cause fixed: worker session now hydrates and streams.')).toBeInTheDocument();

    // Archived worker keeps the read-only composer and omits the unarchive "Continue" button.
    expect(within(workerPane).queryByTestId('archived-continue')).toBeNull();
    const composerWrap = within(workerPane).getByTestId('worker-readonly');
    expect(composerWrap).toHaveAttribute('data-readonly', 'true');
    expect(composerWrap).toHaveTextContent('Read-only worker session — managed by Dev Bot');
  });
});
