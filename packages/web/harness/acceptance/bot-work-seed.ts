/**
 * `&botwork=<scene>` (v0.8.8): Inbox's Tasks on a Host that counts its work
 * (`features.paLifecycleV2`), and Settings › Bot activity. The Host is
 * test/fixtures/bot-work-host.ts, which is held to a real one's answers. Use
 * it with `&bots6=empty`, where Inbox has its conversation.
 *
 * - `all`: one of everything a task, a Worker and a deadline can be.
 * - `clear`: a day like most: two tasks, one of them with a Worker.
 * - `old`: the work of `all` on a Host before v0.8.8, which counts nothing.
 * - `many`: `all` and 300 more tasks.
 * - `unread`: the Host can't say it right now.
 * - `refused`: a Worker begins on one old task and another can't be cancelled,
 *   as soon as the question about them is there.
 *
 * `window.botWork` is the Host, and `window.botWorkSays(connector)` tells the
 * page that something changed, as the socket does.
 */
import type { BotView } from '../../src/bots/bots-client.js';
import { WorkHost, workFetch } from '../../test/fixtures/bot-work-host.js';
import { sessionContractFixture } from '../../test/fixtures/ws-contract.js';
import type { Session } from '@gian/shared';

const MINUTE = 60_000;
const iso = (ago: number) => new Date(Date.now() - ago * MINUTE).toISOString();
const TITLES = ['Read the build log', 'Update the snapshots', 'Look at the slow query', 'Write the changelog entry', 'Try the new parser', 'Compare the two bundles', 'Fix the typo in the footer'];

/** The ones its deadlines name. */
const CONNECTORS = [{ id: 'c-build', name: 'Build monitor' }, { id: 'c-backup', name: 'Backup script' }].map(one => ({ ...one, botId: 'inbox', description: '', icon: 'pulse', wake: true, connected: false, createdAt: iso(9000), lastSeenAt: null, lastEventAt: null, lastHeartbeatAt: null, recentEvents: [] }));

const tool = (total: number, ok: number, first: [number, number], [wrong, denied, failed]: [number, number, number], [usual, slow]: [number, number]) => ({
  total_calls: total, success_count: ok, first_call_count: first[1], first_call_success_count: first[0], schema_failure_count: wrong, permission_denied_count: denied, execution_error_count: failed, p50_latency_ms: usual, p95_latency_ms: slow,
});
const TELEMETRY = {
  ...tool(1284, 1217, [402, 431], [31, 9, 27], [14, 1900]),
  per_tool: {
    im_send: tool(512, 498, [181, 187], [11, 0, 3], [9, 41]), worker_status: tool(264, 262, [58, 58], [0, 0, 2], [6, 22]), work_manage: tool(171, 160, [49, 55], [9, 0, 2], [11, 38]),
    worker_delegate: tool(96, 84, [38, 44], [8, 0, 4], [310, 2600]), im_read: tool(88, 87, [30, 30], [1, 0, 0], [7, 29]), 'browser.open': tool(61, 49, [14, 19], [0, 5, 7], [840, 5200]),
    memory_write: tool(42, 42, [17, 17], [0, 0, 0], [5, 14]), cua: tool(31, 18, [8, 13], [1, 4, 8], [1250, 11_400]), timer_set: tool(18, 17, [6, 7], [1, 0, 0], [8, 21]), owner_ask: tool(1, 0, [1, 1], [0, 0, 1], [12, 12]),
  },
};

export function setUpBotWorkSeed(params: URLSearchParams, bots: BotView[], sync: { sessions: Session[] }, tell: (frame: unknown) => void) {
  const scene = params.get('botwork');
  const inbox = bots.find(bot => bot.id === 'inbox');
  if (!scene || !inbox) return null;
  const host = WorkHost.recorded('inbox');
  host.telemetry = params.get('calls') === 'none' ? null : TELEMETRY;
  if (scene === 'clear') {
    host.jobs = host.jobs.filter(job => ['run', 'none', 'done'].includes(job.id));
    host.work = host.work.filter(work => work.jobId === 'run');
    host.deadlines = host.deadlines.filter(due => due.status === 'active').slice(0, 1);
  }
  if (scene === 'many') {
    for (let n = 1; n <= 300; n += 1) host.jobs.push({ id: `many-${n}`, title: `${TITLES[n % TITLES.length]} (${n})`, goal: '', status: 'open', createdAt: iso(60 + n * 40), updatedAt: iso(50 + n * 40) });
  }
  if (scene === 'unread') for (const what of ['jobs', 'workers', 'deadlines']) host.fail.set(`GET /api/pa/bots/inbox/${what}`, { status: 500, body: { error: 'the disk is full' }, always: true });
  if (scene === 'refused') host.fail.set('POST /api/pa/jobs/old3/cancel', { status: 500, body: { error: 'the disk is full' }, always: true });
  const running = host.activity().counts.working;
  Object.assign(inbox, { activity: 'working', activeWorkers: running, openAsks: 0, openWorkItems: host.jobs.filter(job => job.status === 'open' || job.status === 'waiting').length });
  for (const work of new Map(host.work.map(one => [one.sessionId, one])).values()) {
    sync.sessions.push(sessionContractFixture({
      id: work.sessionId, name: work.title, workspace_id: 'acme', executor: 'codex', type: 'subtask', task_id: 't-inbox', status: work.status === 'running' ? (work.hasPendingInteraction ? 'pending' : 'running') : work.status === 'failed' ? 'error' : 'done',
      created_by_session_id: 'inbox-session', created_by_actor_kind: 'internal_session', model: 'gpt-5.1-codex', thinking_effort: 'high', approval_mode: 'ask', updated_at: work.lastActivityAt,
    } as Parameters<typeof sessionContractFixture>[0]));
  }
  Object.assign(window, { botWork: host, botWorkSays: (connector = false) => tell({ type: connector ? 'connectors:changed' : 'pa:changed', bot_id: 'inbox' }) });
  const ask = workFetch(host);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  return {
    /** What this Host answers; null: the rest of the harness does. */
    async respond(url: string, init?: RequestInit): Promise<Response | null> {
      if (url === '/api/pa/bots/inbox' && (init?.method ?? 'GET') === 'GET') return json(host.detail(inbox));
      if (url === '/api/pa/bots/inbox/activity') return json(host.activity());
      if (scene === 'old') return null;
      if (url === '/api/capabilities') return json({ version: '0.8.8', features: { agentLaunch: true, themeSkins: true, agentSwitch: true, paLifecycleV2: true } });
      if (url === '/api/pa/bots/inbox/connectors' && (init?.method ?? 'GET') === 'GET') return json({ bindings: CONNECTORS });
      if (scene === 'refused' && url === '/api/pa/jobs/old1/cancel') host.work.push({ ...host.work.find(work => work.id === 'old1-1')!, id: 'old1-2', status: 'running', createdAt: iso(0), lastActivityAt: iso(0) });
      const answer = await ask(url, init);
      return answer.status === 404 && !url.startsWith('/api/pa/jobs/') ? null : answer;
    },
  };
}
