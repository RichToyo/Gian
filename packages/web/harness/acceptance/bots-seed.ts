/**
 * `&bots6=<scenario>` (v0.8.2 WS-6b): a busy Inbox for the Bots & Sessions
 * chrome scenes, after the 0.8.0 mock 4 (Dev Bot shipping a beta with its
 * Workers, one question waiting on the owner). Fictional data only.
 *
 * - `work`: Inbox has its conversation, an open job ("Ship acme-web
 *   0.8.0-beta") with three Workers (running, waiting on you, failed), an
 *   open question, and two finished jobs with two done Workers.
 * - `empty`: Inbox has its conversation and nothing in progress or done
 *   (the Task drawer's empty state).
 * - `loading`: Inbox has no conversation yet, and its detail and activity
 *   never answer (the skeletons).
 *
 * `applyBotsSeed` adjusts the harness's bots and state sync in place;
 * `botsSeedResponse` answers the bot and session routes it owns, or null.
 */
import type { PaBotActivityView, PaTaskSummary, Session } from '@gian/shared';
import type { BotDetail, BotView, BotWorker } from '../../src/bots/bots-client.js';
import { sessionContractFixture } from '../../test/fixtures/ws-contract.js';

export type BotsSeedScenario = 'work' | 'empty' | 'loading';

export function botsSeedScenario(value: string | null): BotsSeedScenario | null {
  return value === 'work' || value === 'empty' || value === 'loading' ? value : null;
}

const NOW = Date.parse('2026-12-14T10:00:00.000Z');
const minutesAgo = (n: number) => NOW - n * 60_000;
const iso = (at: number) => new Date(at).toISOString();

const BOT_SESSION = 'inbox-session';
const TASK = 't-inbox';

/** The open job's Workers and the finished job's, as sessions and as the bot's Worker records. */
const WORKERS: Array<{ id: string; title: string; executor: 'claude' | 'codex'; session: string; worker: BotWorker['status']; job: string; minutes: number; report?: string }> = [
  { id: 'w-checkout', title: 'Fix flaky checkout test', executor: 'codex', session: 'running', worker: 'active', job: 'j-ship', minutes: 9,
    report: 'Waiting for the payment iframe before clicking Pay.' },
  { id: 'w-close', title: 'Close #1190 as superseded', executor: 'claude', session: 'pending', worker: 'pending', job: 'j-ship', minutes: 14 },
  { id: 'w-node', title: 'Upgrade Node to 24 in the release workflow', executor: 'codex', session: 'error', worker: 'failed', job: 'j-ship', minutes: 22,
    report: 'The native module build fails on Node 24.' },
  { id: 'w-notes', title: 'Draft the 0.8.0-beta release notes from merged PRs', executor: 'claude', session: 'done', worker: 'completed', job: 'j-notes', minutes: 75 },
  { id: 'w-bisect', title: 'Bisect the cart regression on main', executor: 'codex', session: 'done', worker: 'completed', job: 'j-notes', minutes: 95 },
];

export function applyBotsSeed(scenario: BotsSeedScenario, bots: BotView[], sync: { sessions: Session[] }) {
  const inbox = bots.find(bot => bot.id === 'inbox');
  if (!inbox) return;
  if (scenario === 'loading') return;
  Object.assign(inbox, { sessionId: BOT_SESSION, taskId: TASK },
    scenario === 'work' ? { activity: 'working', activeWorkers: 1, openAsks: 1, openWorkItems: 1 } : {});
  sync.sessions.push(sessionContractFixture({
    id: BOT_SESSION, name: 'Inbox', workspace_id: 'acme', executor: 'claude', status: scenario === 'work' ? 'running' : 'done',
    model: 'claude-opus', thinking_effort: 'high', approval_mode: 'ask', updated_at: iso(minutesAgo(3)),
  } as Parameters<typeof sessionContractFixture>[0]));
  if (scenario !== 'work') return;
  for (const worker of WORKERS) {
    sync.sessions.push(sessionContractFixture({
      id: worker.id, name: worker.title, workspace_id: 'acme', executor: worker.executor, type: 'subtask', task_id: TASK,
      status: worker.session, created_by_session_id: BOT_SESSION, created_by_actor_kind: 'internal_session',
      model: worker.executor === 'claude' ? 'claude-opus' : 'gpt-5.1-codex', thinking_effort: 'high', approval_mode: 'ask',
      updated_at: iso(minutesAgo(worker.minutes)),
    } as Parameters<typeof sessionContractFixture>[0]));
  }
}

function workerRecords(): BotWorker[] {
  return WORKERS.map(worker => ({
    id: `a-${worker.id}`, botId: 'inbox', jobId: worker.job, sessionId: worker.id, title: worker.title,
    agentId: worker.executor, modelId: null, model: worker.executor === 'claude' ? 'Claude Opus' : 'GPT-5.1 Codex', effort: 'high',
    reason: null, status: worker.worker, report: worker.report ?? null,
    createdAt: minutesAgo(worker.minutes + 18), updatedAt: minutesAgo(worker.minutes),
  }));
}

function detail(scenario: BotsSeedScenario, bot: BotView): BotDetail {
  const empty: BotDetail = { bot, workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [] };
  if (scenario !== 'work') return empty;
  return {
    ...empty,
    workItems: [
      { id: 'j-ship', botId: 'inbox', title: 'Ship acme-web 0.8.0-beta', goal: 'Get main green, close the superseded issues and tag 0.8.0-beta.',
        status: 'open', sessionId: BOT_SESSION, createdAt: minutesAgo(40), updatedAt: minutesAgo(9) },
      { id: 'j-notes', botId: 'inbox', title: 'Release notes for 0.8.0-beta', goal: 'Draft the notes from the merged PRs.',
        status: 'done', summary: 'Drafted in notes/release-0.8.md', sessionId: BOT_SESSION, createdAt: minutesAgo(130), updatedAt: minutesAgo(75) },
    ],
    workers: workerRecords(),
    asks: [{ id: 'ask-1190', botId: 'inbox', jobId: 'j-ship', question: 'Close #1190 as superseded?', options: ['Close #1190', 'Keep it open'],
      sessionId: 'w-close', interactionId: null, status: 'open', answer: null, createdAt: minutesAgo(14), answeredAt: null }],
  };
}

function task(id: string, title: string, state: PaTaskSummary['state'], minutes: number, extra: Partial<PaTaskSummary> = {}): PaTaskSummary {
  return { id, botId: 'inbox', title, goal: '', state, startedAt: minutesAgo(minutes + 40), updatedAt: minutesAgo(minutes),
    finishedAt: state === 'done' || state === 'failed' ? minutesAgo(minutes) : null, startedBy: 'owner', currentStep: null,
    workers: { active: 0, total: 0 }, openAsks: 0, outcome: null, historySessionId: null, ...extra } as PaTaskSummary;
}

function activity(scenario: BotsSeedScenario): PaBotActivityView {
  const base: PaBotActivityView = { botId: 'inbox', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 },
    needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null };
  if (scenario !== 'work') return base;
  return {
    ...base,
    activity: 'needs_you',
    counts: { working: 1, needsYou: 1, watching: 0 },
    working: [task('j-ship', 'Ship acme-web 0.8.0-beta', 'working', 9, { workers: { active: 2, total: 3 }, openAsks: 1 })],
    done: [
      task('j-notes', 'Release notes for 0.8.0-beta', 'done', 75, { workers: { active: 0, total: 2 }, outcome: { summary: 'Drafted in notes/release-0.8.md', artifacts: {} } as PaTaskSummary['outcome'] }),
      task('d-e2e', 'Nightly e2e', 'done', 480, { startedBy: 'automation', outcome: { summary: '212 passed', artifacts: {} } as PaTaskSummary['outcome'] }),
    ],
  };
}

/** A short transcript for the bot's conversation and the open Worker. */
function events(sessionId: string) {
  const turns: Array<[string, string]> = sessionId === BOT_SESSION
    ? [['Before you merge, check the flaky checkout test on Safari. Don’t change the timeouts.', 'On it. I started a Worker on the WebKit run and will report back here.'],
      ['Profile the checkout bundle and list the three biggest modules.', 'The three biggest are the payment SDK, the date library and the cart store.']]
    : [['Fix the flaky checkout test on Safari without changing the timeouts.', 'WebKit clicks Pay before the payment iframe is ready. I am adding a wait for the iframe’s ready message instead of a timeout.']];
  const start = minutesAgo(50);
  return turns.flatMap(([text, answer], index) => [
    { session_id: sessionId, turn: index + 1, call_id: `u${index}`, event: 'user_message', ts: start + index * 20 * 60_000, data: { text } },
    { session_id: sessionId, turn: index + 1, call_id: `a${index}`, event: 'assistant_text', ts: start + index * 20 * 60_000 + 30_000, data: { text: answer, itemId: `a${index}` } },
  ]);
}

const never = () => new Promise<never>(() => undefined);

/**
 * Answers the routes this seed owns. Returns a body to serve as JSON, a
 * promise that never settles (`loading`), or null for every other route.
 */
export function botsSeedResponse(scenario: BotsSeedScenario, url: string, init: RequestInit | undefined, bots: BotView[], sessions: Session[]):
  { body: unknown; status?: number } | Promise<never> | null {
  if ((init?.method ?? 'GET') !== 'GET') return null;
  const path = new URL(url, 'http://harness.test').pathname;
  const inbox = bots.find(bot => bot.id === 'inbox');
  if (path === '/api/pa/bots/inbox' && inbox) return scenario === 'loading' ? never() : { body: detail(scenario, inbox) };
  if (path === '/api/pa/bots/inbox/activity') return scenario === 'loading' ? never() : { body: activity(scenario) };
  const eventsMatch = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
  if (eventsMatch && (eventsMatch[1] === BOT_SESSION || WORKERS.some(worker => worker.id === eventsMatch[1]))) return { body: events(eventsMatch[1]!) };
  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
  if (sessionMatch) {
    const session = sessions.find(candidate => candidate.id === decodeURIComponent(sessionMatch[1]!));
    if (session) return { body: session };
  }
  return null;
}
