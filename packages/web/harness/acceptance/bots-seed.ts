/**
 * `&bots6=<scenario>` (v0.8.2 WS-6b): a busy Inbox for the Bots & Sessions
 * chrome scenes, after the 0.8.0 mock 4 (Dev Bot shipping a beta with its
 * Workers, one question waiting on the owner). Fictional data only.
 *
 * - `work`: Inbox has its conversation, an open job ("Ship acme-web
 *   0.8.0-beta") with three Workers (running, waiting on you, failed), an
 *   open question, and two finished jobs with two done Workers.
 * - `full` (v0.8.5): `work`, and everything else a bot's tabs and a session's
 *   Status can show: a Worker's request, a running job with a step,
 *   timers and automations, memory files, and the cart session with
 *   a plan, subagents, changed files and a context.
 * - `sessions` (v0.8.5): `full`, and Workers without a task, one that was given
 *   work twice, one whose message was set aside, archived ones, and chats from
 *   before 0.7. `&workers=<n>` adds that many finished ones.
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

export type BotsSeedScenario = 'work' | 'full' | 'sessions' | 'empty' | 'loading';

export function botsSeedScenario(value: string | null): BotsSeedScenario | null {
  return value === 'work' || value === 'full' || value === 'sessions' || value === 'empty' || value === 'loading' ? value : null;
}

const NOW = Date.parse('2026-12-14T10:00:00.000Z');
const minutesAgo = (n: number) => NOW - n * 60_000;
const iso = (at: number) => new Date(at).toISOString();

const BOT_SESSION = 'inbox-session';
const TASK = 't-inbox';
const CART = 'cart';

/** The open job's Workers and the finished job's, as sessions and as the bot's Worker records. */
interface SeedWorker { id: string; title: string; executor: 'claude' | 'codex'; session: string; worker: BotWorker['status']; job: string; minutes: number; report?: string; archived?: true; setAside?: true; again?: true }
const WORKERS: SeedWorker[] = [
  { id: 'w-checkout', title: 'Fix flaky checkout test', executor: 'codex', session: 'running', worker: 'active', job: 'j-ship', minutes: 9,
    report: 'Waiting for the payment iframe before clicking Pay.' },
  { id: 'w-close', title: 'Close #1190 as superseded', executor: 'claude', session: 'pending', worker: 'pending', job: 'j-ship', minutes: 14 },
  { id: 'w-node', title: 'Upgrade Node to 24 in the release workflow', executor: 'codex', session: 'error', worker: 'failed', job: 'j-ship', minutes: 22,
    report: 'The native module build fails on Node 24.' },
  { id: 'w-notes', title: 'Draft the 0.8.0-beta release notes from merged PRs', executor: 'claude', session: 'done', worker: 'completed', job: 'j-notes', minutes: 75 },
  { id: 'w-bisect', title: 'Bisect the cart regression on main', executor: 'codex', session: 'done', worker: 'completed', job: 'j-notes', minutes: 95 },
];

/** With `sessions`: Workers without a task, and what a list of them can hold else. */
const MORE_WORKERS: SeedWorker[] = [
  { id: 'w-flags', title: 'List the feature flags nobody reads', executor: 'claude', session: 'running', worker: 'active', job: '', minutes: 4 },
  { id: 'w-seeds', title: 'Rename the seed files', executor: 'codex', session: 'done', worker: 'completed', job: '', minutes: 31, setAside: true },
  { id: 'w-links', title: 'Check the links in the docs', executor: 'claude', session: 'done', worker: 'completed', job: '', minutes: 48, again: true },
  { id: 'w-icons', title: 'Try the smaller icon set', executor: 'codex', session: 'done', worker: 'stopped', job: '', minutes: 190 },
  { id: 'w-old-lint', title: 'Turn on the stricter lint rules', executor: 'claude', session: 'done', worker: 'completed', job: 'j-notes', minutes: 4_300, archived: true },
  { id: 'w-old-ci', title: 'Cache the browser in CI', executor: 'codex', session: 'error', worker: 'failed', job: '', minutes: 8_700, archived: true },
];
const EARLIER = [{ id: 'h-search', title: 'Search index spike' }, { id: 'h-lists', title: 'Weekly list of open pull requests' }];
const TITLES = ['Read the build log', 'Update the snapshots', 'Look at the slow query', 'Write the changelog entry', 'Try the new parser', 'Compare the two bundles', 'Fix the typo in the footer'];
const manyWorkers = (n: number): SeedWorker[] => Array.from({ length: n }, (_, index) => ({
  id: `w-many-${index}`, title: `${TITLES[index % TITLES.length]} (${index + 1})`, executor: index % 3 ? 'claude' : 'codex', session: 'done', worker: 'completed', job: '', minutes: 300 + index * 37,
}));

/** The Workers of this page: `&bots6=…` and `&workers=<n>`. */
const workersFor = (scenario: BotsSeedScenario): SeedWorker[] =>
  (scenario === 'sessions' ? [...WORKERS, ...MORE_WORKERS, ...manyWorkers(Number(new URLSearchParams(location.search).get('workers')) || 0)] : WORKERS);

const workerSession = (worker: SeedWorker) => sessionContractFixture({
  id: worker.id, name: worker.title, workspace_id: 'acme', executor: worker.executor, type: 'subtask', task_id: TASK,
  status: worker.session, created_by_session_id: BOT_SESSION, created_by_actor_kind: 'internal_session',
  model: worker.executor === 'claude' ? 'claude-opus' : 'gpt-5.1-codex', thinking_effort: 'high', approval_mode: 'ask',
  updated_at: iso(minutesAgo(worker.minutes)), ...(worker.archived && { archived: 1 }),
} as Parameters<typeof sessionContractFixture>[0]);

export function applyBotsSeed(scenario: BotsSeedScenario, bots: BotView[], sync: { sessions: Session[] }) {
  const inbox = bots.find(bot => bot.id === 'inbox');
  if (!inbox) return;
  if (scenario === 'loading') return;
  const works = scenario === 'work' || scenario === 'full' || scenario === 'sessions';
  Object.assign(inbox, { sessionId: BOT_SESSION, taskId: TASK },
    works ? { activity: 'working', activeWorkers: 1, openAsks: 1, openWorkItems: 1 } : {});
  sync.sessions.push(sessionContractFixture({
    id: BOT_SESSION, name: 'Inbox', workspace_id: 'acme', executor: 'claude', status: works ? 'running' : 'done',
    model: 'claude-opus', thinking_effort: 'high', approval_mode: 'ask', updated_at: iso(minutesAgo(3)),
  } as Parameters<typeof sessionContractFixture>[0]));
  if (!works) return;
  const cart = sync.sessions.find(session => session.id === CART);
  if (cart && scenario !== 'work') {
    Object.assign(cart, { status: 'running', agent_name: 'Codex', model: 'gpt-5.1-codex', thinking_effort: 'high', context_tokens_used: 152_000, context_window_tokens: 400_000,
      conversation_usage_complete: 1, conversation_total_tokens: 1_250_000, conversation_input_tokens: 1_000_000, conversation_output_tokens: 250_000 });
  }
  // An archived one is not in the app's list; its own address still has it.
  for (const worker of workersFor(scenario)) if (!worker.archived) sync.sessions.push(workerSession(worker));
}

function workerRecords(scenario: BotsSeedScenario): BotWorker[] {
  return workersFor(scenario).flatMap(worker => {
    const record = {
      id: `a-${worker.id}`, botId: 'inbox', jobId: worker.job, sessionId: worker.id, title: worker.title,
      agentId: worker.executor, modelId: null, model: worker.executor === 'claude' ? 'Claude Opus' : 'GPT-5.1 Codex', effort: 'high',
      reason: null, status: worker.worker, report: worker.report ?? null, ...(worker.setAside && { waitingForDecision: true }),
      createdAt: minutesAgo(worker.minutes + 18), updatedAt: minutesAgo(worker.minutes),
    } as BotWorker;
    // Given work twice: an older record of the same session, with its first title.
    return worker.again ? [record, { ...record, id: `${record.id}-first`, title: 'Collect the links in the docs', status: 'failed', createdAt: minutesAgo(400), updatedAt: minutesAgo(380) } as BotWorker] : [record];
  });
}

function detail(scenario: BotsSeedScenario, bot: BotView): BotDetail {
  const empty: BotDetail = { bot, workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [] };
  if (scenario !== 'work' && scenario !== 'full' && scenario !== 'sessions') return empty;
  const more = scenario !== 'work';
  return {
    ...empty,
    ...(more && {
      followups: [{ id: 'f-ci', note: 'Look at the WebKit run again', dueAt: NOW + 26 * 60_000, status: 'scheduled' }],
      automations: [{ id: 's-morning', name: 'Morning triage', status: 'active', trigger: { kind: 'recurring', recurrence: { frequency: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5], localTime: '09:00' } }, next_run_at: iso(NOW + 23 * 3_600_000) }],
    } as unknown as Partial<BotDetail>),
    workItems: [
      ...(more ? [{ id: 'j-lock', botId: 'inbox', title: 'Bump the test runner and the lockfile', goal: 'One version everywhere.', status: 'open', sessionId: BOT_SESSION, createdAt: minutesAgo(11), updatedAt: minutesAgo(10) }] : []),
      { id: 'j-ship', botId: 'inbox', title: 'Ship acme-web 0.8.0-beta', goal: 'Get main green, close the superseded issues and tag 0.8.0-beta.',
        status: 'open', sessionId: BOT_SESSION, createdAt: minutesAgo(40), updatedAt: minutesAgo(9) },
      { id: 'j-notes', botId: 'inbox', title: 'Release notes for 0.8.0-beta', goal: 'Draft the notes from the merged PRs.',
        status: 'done', summary: 'Drafted in notes/release-0.8.md', sessionId: BOT_SESSION, createdAt: minutesAgo(130), updatedAt: minutesAgo(75) },
    ],
    workers: workerRecords(scenario),
    asks: [{ id: 'ask-1190', botId: 'inbox', jobId: 'j-ship', question: 'Close #1190 as superseded?', options: ['Close #1190', 'Keep it open'],
      sessionId: 'w-close', interactionId: null, status: 'open', answer: null, createdAt: minutesAgo(14), answeredAt: null }],
  };
}

function task(id: string, title: string, state: PaTaskSummary['state'], minutes: number, extra: Partial<PaTaskSummary> = {}): PaTaskSummary {
  return { id, botId: 'inbox', title, goal: '', state, startedAt: minutesAgo(minutes + 40), updatedAt: minutesAgo(minutes),
    finishedAt: state === 'done' || state === 'failed' ? minutesAgo(minutes) : null, startedBy: 'owner', currentStep: null,
    workers: { active: 0, total: 0 }, openAsks: 0, outcome: null, historySessionId: null, ...extra } as PaTaskSummary;
}

const MEMORY = ['MEMORY.md', 'journal/2026-12-12.md', 'journal/2026-12-13.md', 'journal/2026-12-14.md', 'notes/releases.md', 'notes/webkit.md'];

function activity(scenario: BotsSeedScenario): PaBotActivityView {
  const base: PaBotActivityView = { botId: 'inbox', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 },
    needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null };
  if (scenario !== 'work' && scenario !== 'full' && scenario !== 'sessions') return base;
  const more = scenario !== 'work';
  return {
    ...base,
    activity: 'needs_you',
    counts: { working: 1, needsYou: 1, watching: 0 },
    ...(more && {
      needsYou: [
        { kind: 'ask', id: 'ask-1190', title: 'Close #1190 as superseded?', detail: 'Ship acme-web 0.8.0-beta', options: ['Close #1190', 'Keep it open'], at: minutesAgo(14), taskId: 'j-ship', sessionId: 'w-close', interactionId: null },
        { kind: 'approval', id: 'ap-push', title: 'git push origin release/0.8', detail: 'command', options: [], at: minutesAgo(5), taskId: null, sessionId: BOT_SESSION, interactionId: 'ap-push' },
      ],
      watching: [
        { kind: 'automation', id: 's-morning', title: 'Morning triage', detail: 'Weekdays at 09:00', status: 'active', lastFiredAt: minutesAgo(60), nextRunAt: NOW + 23 * 3_600_000 },
        { kind: 'automation', id: 's-sweep', title: 'Flaky test sweep', detail: 'Daily at 23:00', status: 'paused', lastFiredAt: null, nextRunAt: null },
        { kind: 'connector', id: 'c-ci', title: 'Build monitor', detail: 'Wakes the bot', status: 'active', lastFiredAt: minutesAgo(9), nextRunAt: null },
      ],
      memoryUpdatedAt: minutesAgo(25), context: { used: 152_000, window: 400_000, updatedAt: minutesAgo(1) },
    }),
    working: [
      task('j-ship', 'Ship acme-web 0.8.0-beta', 'working', 9, { workers: { active: 2, total: 3 }, openAsks: 1, ...(more && { currentStep: { index: 2, total: 3, title: 'Fix the checkout test' } }) }),
      ...(more ? [task('j-lock', 'Bump the test runner and the lockfile', 'working', 10)] : []),
    ],
    done: [
      task('j-notes', 'Release notes for 0.8.0-beta', 'done', 75, { workers: { active: 0, total: 2 }, outcome: { summary: 'Drafted in notes/release-0.8.md', artifacts: {} } as PaTaskSummary['outcome'] }),
      task('d-e2e', 'Nightly e2e', 'done', 480, { startedBy: 'automation', outcome: { summary: '212 passed', artifacts: {} } as PaTaskSummary['outcome'] }),
    ],
  };
}

/** What the Status of a session can show: a plan, a subagent, changed files, a turn that ended. */
function cartEvents() {
  const at = (n: number) => minutesAgo(n), row = (turn: number, id: string, event: string, ts: number, data: object) => ({ session_id: CART, turn, call_id: id, event, ts, data });
  return [
    row(1, 'cu', 'user_message', at(30), { text: 'Move the cart store to the new reducer.' }),
    row(1, 'cp', 'plan_update', at(29), { text: '- [x] Read the store\n- [x] Write the reducer\n- [ ] Move the callers\n- [ ] Delete the old store', delta: false }),
    row(1, 'cs', 'agent_spawn', at(28), { itemId: 'cs', provider: 'codex', description: 'Find every caller of the store', agentType: 'Explore', status: 'done' }),
    row(1, 'cf', 'file_change', at(26), { files: [{ path: 'src/cart/reducer.ts', added: 84, removed: 0 }, { path: 'src/cart/store.ts', added: 3, removed: 41 }] }),
    row(1, 'ca', 'assistant_text', at(25), { text: 'The reducer is there; next come the callers.', itemId: 'ca' }),
    row(1, 'ce', 'turn_completed', at(24), {}),
  ];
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
  if (scenario === 'full' || scenario === 'sessions') {
    if (path === '/api/pa/bots/inbox/memory') return { body: { dir: '/tmp/inbox', files: MEMORY.map((name, index) => ({ path: name, size: 900, modifiedAt: minutesAgo(25 + index * 60) })) } };
    if (path === '/api/pa/bots/inbox/memory/file') return { body: { path: 'MEMORY.md', content: '# Inbox\n\n- Ships acme-web on Mondays and Thursdays.\n- Never changes a timeout to make a test pass.\n- The owner wants one summary a day.', modifiedAt: minutesAgo(25) } };
    if (path === `/api/sessions/${CART}/events`) return { body: cartEvents() };
  }
  if (scenario === 'sessions' && path === '/api/pa/jobs') return { body: { jobs: EARLIER.map(chat => ({ id: `j-${chat.id}`, botId: 'inbox', title: chat.title, historySessionId: chat.id })) } };
  const read = [...workersFor(scenario), ...EARLIER];
  const eventsMatch = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
  if (eventsMatch && (eventsMatch[1] === BOT_SESSION || read.some(worker => worker.id === eventsMatch[1]))) return { body: events(eventsMatch[1]!) };
  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
  if (sessionMatch) {
    const session = sessions.find(candidate => candidate.id === decodeURIComponent(sessionMatch[1]!));
    if (session) return { body: session };
    const old = MORE_WORKERS.find(worker => worker.id === sessionMatch[1]) ?? EARLIER.find(chat => chat.id === sessionMatch[1]);
    if (old && scenario === 'sessions') {
      return { body: 'minutes' in old ? workerSession(old) : sessionContractFixture({ id: old.id, name: old.title, workspace_id: 'acme', executor: 'claude', status: 'done', archived: 1, updated_at: iso(minutesAgo(90_000)) } as Parameters<typeof sessionContractFixture>[0]) };
    }
  }
  return null;
}
