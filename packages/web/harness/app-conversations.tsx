/**
 * Dev-only screenshot harness: the real App mounted against a fake local
 * Host. `?host=channels` serves the 0.7.4 conversation routes from the
 * contract fixtures (test/fixtures/conversation-host.ts, followed threads
 * included); `?host=today` answers them 404 like today's Host. The socket
 * signs in and sends one state sync; nothing leaves the browser.
 * `&theme=warm|dark|light`; `&paged=1` gives Build's history an older page
 * ("Show earlier messages"); `&fail=1` refuses every channel send;
 * `&decision=1` puts the Worker's approval on the thread's first reply
 * (answered by occurrence through the owner route); `&decision=inputs`
 * makes it a structured question with typed fields; `&answerfail=1` has
 * the Host refuse the answer; `&activity=paged` serves Status › Tasks
 * activity two lines a page, `&activity=fail` also refuses the first page read;
 * `&botsession=1` gives Inbox its bot session (IM composer uploads go to
 * its attachment store; Bot Settings lists Claude's models and modes);
 * `&desktop=1` plays the desktop app's `gianDesktop.files` (dropped and
 * picked files have paths under /Users/owner/Coding/acme-web; "+" answers
 * with two files and a folder);
 * `&reactions=1` serves Inbox's DM rows with reactions (0.7.6 reactions);
 * `&longthread=N` gives every thread N replies (a long thread to scroll);
 * `&longhistory=N` gives every channel's history N posts;
 * `&filter=needs` starts the sidebar on Needs you; `&files=1` attaches two
 * files to the Build root. Two bots (Inbox, Review).
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import { App } from '../src/App.js';
import { fixtureHost, fixtureReactions } from '../test/fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from '../test/fixtures/ws-contract.js';
import '../src/styles/index.css';

const params = new URLSearchParams(window.location.search);
const theme = (params.get('theme') ?? 'warm') as 'warm' | 'dark' | 'light';
const paged = params.get('paged') === '1';
const failSends = params.get('fail') === '1';
const decision = params.get('decision') === '1' || params.get('decision') === 'inputs';
const withInputs = params.get('decision') === 'inputs';
const answerFails = params.get('answerfail') === '1';
const files = params.get('files') === '1';
const longThread = Number(params.get('longthread') ?? 0);
const lengthen = (page: { items: Array<Record<string, unknown>>; root: { summary: { replyCount: number } } }) => {
  const sample = page.items.find(item => item.kind === 'reply') ?? page.items[0];
  if (!sample) return page;
  const lastSeq = Math.max(...page.items.map(item => Number(item.seq) || 0));
  const extra = Array.from({ length: Math.max(0, longThread - page.items.length) }, (_, i) => ({
    ...sample, id: `long-${i}`, seq: lastSeq + i + 1, createdAt: Number(sample.createdAt ?? 0) + i + 1, alsoSend: false,
    text: i % 5 === 4 ? `Reply ${i + 1}: a longer note that wraps over more than one line, to show the list grows and scrolls while the box stays put.` : `Reply ${i + 1}`,
  }));
  return { ...page, items: [...page.items, ...extra], root: { ...page.root, summary: { ...page.root.summary, replyCount: page.items.length + extra.length } } };
};
const longHistory = Number(params.get('longhistory') ?? 0);
const lengthenHistory = (page: { items: Array<Record<string, unknown>>; readThrough?: number }) => {
  const sample = page.items.find(item => item.kind === 'post');
  if (!sample) return page;
  const count = Math.max(0, longHistory - page.items.length);
  // Older posts take seq 1…count; the real rows move up behind them.
  const older = Array.from({ length: count }, (_, i) => ({
    ...sample, id: `old-${i}`, seq: i + 1, createdAt: i + 1,
    text: `Earlier post ${i + 1}`, summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  }));
  const shifted = page.items.map(item => ({ ...item, seq: Number(item.seq) + count }));
  return { ...page, items: [...older, ...shifted], ...(typeof page.readThrough === 'number' ? { readThrough: page.readThrough + count } : {}) };
};
const tamper = (url: string, body: unknown): unknown => {
  if (longThread > 0 && url.includes('/threads/')) body = lengthen(body as Parameters<typeof lengthen>[0]);
  if (longHistory > 0 && url.endsWith('/history')) body = lengthenHistory(body as Parameters<typeof lengthenHistory>[0]);
  if (files && url.endsWith('/build/history')) {
    const page = body as { items: Array<Record<string, unknown>> };
    return { ...page, items: page.items.map(item => (item.id === 'question'
      ? { ...item, attachments: [{ ref: 'log', name: 'build-1482.log', kind: 'file' }, { ref: 'shot', name: 'failing-step.png', kind: 'image' }] }
      : item)) };
  }
  if (paged && url.endsWith('/build/history')) return { ...(body as object), nextCursor: 'older' };
  if (decision && url.endsWith('/threads/question')) {
    const page = body as { items: Array<Record<string, unknown>> };
    const response = { inputs: withInputs ? [
      { id: 'why', label: 'Why is it safe to run?', type: 'text', required: true },
      { id: 'scope', label: 'Scope', type: 'single_select', required: false,
        choices: [{ value: 'web', displayName: 'Web only' }, { value: 'all', displayName: 'Every package' }] },
      { id: 'checks', label: 'Also run', type: 'multi_select', required: false,
        choices: [{ value: 'lint', displayName: 'Lint' }, { value: 'types', displayName: 'Types' }, { value: 'e2e', displayName: 'E2E' }] },
      { id: 'notify', label: 'Tell me when it finishes', type: 'boolean', required: false },
      { id: 'token', label: 'Deploy token', type: 'text', required: false, sensitive: true },
    ] : [], choices: [
      { kind: 'native', optionId: 'once', label: 'Allow once', decision: 'allow_once' },
      { kind: 'decision', label: 'Decline', decision: 'decline' },
    ] };
    return { ...page, items: page.items.map((item, index) => (index === 0
      ? { ...item, text: 'Running the release check needs your approval.', decision: { occurrenceId: 'occurrence', workerName: 'Verifier', response } }
      : item)) };
  }
  return body;
};
const activity = params.get('activity');
const host = params.get('host') === 'channels'
  ? fixtureHost({ followed: true, tamper, ...(params.get('reactions') === '1' ? { reactions: fixtureReactions() } : {}), ...(activity ? { activityPage: 2, activityFails: activity === 'fail' ? 1 : 0 } : {}) })
  : null;
const botView = (id: string, name: string, color: string) => ({
  id, name, instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId: null, workspaceId: null, taskId: null,
  conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0,
  openAsks: 0, openWorkItems: 0, color, icon: null,
});
const botSession = params.get('botsession') === '1';
if (params.get('desktop') === '1') {
  const root = '/Users/owner/Coding/acme-web';
  (window as unknown as { gianDesktop: unknown }).gianDesktop = {
    files: {
      // A clipboard screenshot has no place on disk.
      pathForFile: (file: File) => (file.name === 'image.png' ? '' : `${root}/docs/${file.name}`),
      pick: async () => ({ rejected: [], paths: [
        { kind: 'file', path: `${root}/packages/desktop/electron-builder.yml`, name: 'electron-builder.yml', mime: 'application/octet-stream' },
        { kind: 'folder', path: `${root}/build/logs`, name: 'logs', mime: null },
        { kind: 'file', path: `${root}/docs/release-notes.md`, name: 'release-notes.md', mime: 'text/markdown' },
      ] }),
    },
  };
}
const bots = host ? [{ ...botView('inbox', 'Inbox', 'green'), ...(botSession ? { sessionId: 'inbox-session' } : {}) }, botView('review', 'Review', 'blue')] : [];
if (params.get('filter')) localStorage.setItem('gian.conversations.filter', params.get('filter')!);
else localStorage.removeItem('gian.conversations.filter');
const workspace = { id: 'acme', name: 'acme-web', path: '/tmp/acme-web', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-12-08T08:00:00.000Z', updated_at: '2026-12-08T08:00:00.000Z' };
const sync = stateSyncFixture();
sync.config.locale = 'en';
(sync.config as { theme: string }).theme = theme;
sync.workspaces = [workspace];
sync.sessions = [
  sessionContractFixture({ id: 'cart', name: 'Refactor the cart store', workspace_id: 'acme', executor: 'codex', updated_at: '2026-12-08T09:40:00.000Z' }),
  sessionContractFixture({ id: 'playwright', name: 'Upgrade Playwright', workspace_id: 'acme', executor: 'claude', updated_at: '2026-12-08T08:40:00.000Z' }),
];
if (botSession) {
  sync.sessions.push(sessionContractFixture({ id: 'inbox-session', name: 'Inbox', workspace_id: 'acme', executor: 'claude', updated_at: '2026-12-08T07:00:00.000Z',
    model: 'claude-opus', thinking_effort: 'high', approval_mode: 'ask' } as Parameters<typeof sessionContractFixture>[0]));
}
localStorage.setItem('gian.gettingStarted.hidden', '1');
localStorage.setItem('gian.messages.open', JSON.stringify(['repo:acme']));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url === '/api/pa/bots') return json({ bots, agents: [], enabled: true });
  if (url.startsWith('/api/pa/decisions/') && answerFails) return json({ error: 'The Worker went offline before your answer arrived.' }, 409);
  if (url.startsWith('/api/pa/channels') || url.startsWith('/api/pa/bots/') || url.startsWith('/api/pa/followed-threads') || url.startsWith('/api/pa/decisions/')) {
    if (failSends && init?.method === 'POST') return json({ error: 'Host unavailable' }, 503);
    return host ? host.fn(input, init) : json({ error: 'Not found' }, 404);
  }
  if (botSession && /^\/api\/sessions\/[^/]+\/attachments$/.test(url) && init?.method === 'POST') {
    const file = (init.body as FormData).get('file') as File;
    return json({ path: `/Users/owner/Library/Application Support/Gian/attachments/inbox/${file.name}`, name: file.name, size: file.size, mime: file.type });
  }
  if (botSession && url.startsWith('/api/proxy/claude/')) {
    const models = [
      { id: 'claude-opus', model: 'claude-opus', displayName: 'Claude Opus', description: 'Most capable', hidden: false, isDefault: true, defaultEffort: 'high', supportedEfforts: ['low', 'medium', 'high', 'max'] },
      { id: 'claude-sonnet', model: 'claude-sonnet', displayName: 'Claude Sonnet', description: 'Fast and capable', hidden: false, isDefault: false, defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'] },
    ];
    return url.includes('/models') ? json({ models }) : json({ models, modes: [], slashCommands: [], capabilities: {} });
  }
  if (url === '/api/auth/me') return json({ user: 'owner' });
  if (url === '/api/auth/ws-token') return json({ token: 'harness' });
  if (url === '/api/settings') return json(sync.config);
  if (url.startsWith('/api/agents')) return json({ agents: [] });
  if (url === '/api/apps') return json({ apps: [] });
  if (url === '/api/workspaces') return json([workspace]);
  if (url === '/api/sessions') return json(sync.sessions);
  if (url === '/api/tasks' || url === '/api/working_trees') return json([]);
  return json({ error: 'Not served by the harness' }, 404);
}) as typeof fetch;

/** Signs in and sends the state sync; swallows everything else. */
class HarnessSocket extends EventTarget {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  constructor(readonly url: string) {
    super();
    setTimeout(() => { this.readyState = 1; this.fire('open', new Event('open')); }, 10);
  }
  private fire(type: string, ev: Event) {
    (this as unknown as Record<string, ((ev: Event) => void) | null>)[`on${type}`]?.(ev);
    this.dispatchEvent(ev);
  }
  private deliver(payload: unknown) {
    setTimeout(() => this.fire('message', new MessageEvent('message', { data: JSON.stringify(payload) })), 0);
  }
  send(data: string) {
    const frame = JSON.parse(data) as { type?: string };
    if (frame.type === 'auth') { this.deliver({ type: 'auth_ok', user: 'owner' }); this.deliver(sync); }
  }
  close() { this.readyState = 3; }
}
(window as unknown as { WebSocket: unknown }).WebSocket = HarnessSocket;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <GianIconProvider>
      <App />
    </GianIconProvider>
  </StrictMode>,
);
