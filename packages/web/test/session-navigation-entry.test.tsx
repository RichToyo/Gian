import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { frontTab, openTabs } from './front-tab.js';
import type {
  Approval,
  GianScreenshotCapture,
  InboxItemPublic,
  Schedule,
  ScheduleRun,
  Session,
  SideChatInfo,
  StateSyncMessage,
  Task,
  Workspace,
} from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { WorkingTree } from '../src/api.js';
import { App } from '../src/App.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { __resetInboxForTests } from '../src/controllers/inbox.js';
import { __resetPendingApprovals } from '../src/controllers/pending-approvals.js';
import type { GianDesktopNavigationTarget, GianScreenshotApi } from '../src/desktop-bridge.js';
import { __resetFeedback } from '../src/feedback.js';
import { __resetPreviewForTests } from '../src/panels8/preview-model.js';
import { __resetSessionSidesForTests } from '../src/panels8/SessionSide.js';
import { makeInboxItem } from './inbox-fixtures.js';
import {
  FORK_NAVIGATION_STORAGE_KEY,
  reloadNavigationIntentClock,
  rememberForkNavigation,
  resetNavigationIntentSequence,
} from '../src/presentation/fork-navigation.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { makeRun, makeSchedule } from './schedule-fixtures.js';
import { getMockWebSockets, mockFetch, resetMockWebSockets } from './setup.js';
import { IDE_LAYOUT_STORAGE_KEY } from '../src/workbench/use-ide-layout.js';

/** 0.8 M8: the 0.7 Messages list no longer stands in for IM, so a session's
 *  row is in Bots & Sessions, under its repo folder (folded at first). */
async function sessionRow(id: string): Promise<HTMLElement> {
  return waitFor(() => {
    const sidebar = screen.getByTestId('bots8-sidebar');
    for (const fold of sidebar.querySelectorAll<HTMLElement>('[data-testid^="bots8-repo:"] > button[aria-expanded="false"]')) fireEvent.click(fold);
    return within(within(sidebar).getByTestId(`bots8-session:${id}`)).getByTestId(`session-row-${id}`);
  });
}

/** The sidebar starts on Bots & Sessions (top bar IM | Bots, M5). */
function startOnBots(): void {
  localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify({ sidebar: { view: 'messages', scope: 'bots' } }));
}

const workspace: Workspace = {
  id: 'workspace-nav',
  name: 'Navigation workspace',
  path: '/tmp/navigation-workspace',
  sort_order: 0,
  hidden: 0,
  pinned: 0,
  created_at: '2026-08-08T00:00:00.000Z',
  updated_at: '2026-08-08T00:00:00.000Z',
};

const claudeMd = { exists: false, lines: 0, mtime: null };

const navigationTree: WorkingTree = {
  id: 'ws:workspace-nav',
  kind: 'workspace',
  label: 'gian-dev-release-0-6-7',
  path: workspace.path,
  branch: 'main',
  workspace_id: workspace.id,
  workspace_name: workspace.name,
  session_id: null,
  session_name: null,
};

const navigationRepo = {
  git: {
    isRepo: true,
    remote: null,
    defaultBranch: 'main',
    currentBranch: 'main',
    lastCommit: null,
    modifiedCount: 0,
    pendingOp: null,
  },
  claudeMd,
};

const navigationBranches = [{
  name: 'main',
  upstream: null,
  ahead: 0,
  behind: 0,
  gone: false,
  lastCommit: null,
  worktreePath: workspace.path,
  isWorktreeBranch: false,
  session: null,
}];

const navigationTrees = [{
  id: 'main',
  kind: 'main' as const,
  label: 'gian-dev-release-0-6-7',
  path: workspace.path,
  branch: 'main',
  isDirty: false,
  modifiedCount: 0,
  claudeMd,
}];

function worktreeSearchPage() {
  return {
    results: [{
      id: 'wt-nav',
      kind: 'worktree',
      title: 'gian-dev-release-0-6-7',
      ranges: [],
      target: {
        type: 'worktree',
        working_tree_id: 'ws:workspace-nav',
        workspace_id: workspace.id,
        session_id: null,
        archived: false,
      },
      updated_at: '2026-08-08T00:00:00.000Z',
      archived: false,
    }],
    next_cursor: null,
    coverage: { state: 'ready', complete: true, indexed: 1, pending: 0 },
  };
}

const task: Task = {
  id: 'task-1',
  name: 'Ship',
  description: null,
  status: 'open',
  created_at: '2026-08-08T00:00:00.000Z',
  updated_at: '2026-08-08T00:00:00.000Z',
  pinned_at: null,
};

const world: {
  sessions: Session[];
  /** Active list returned by GET /api/sessions when it should differ from the snapshot. */
  activeOverride: Session[] | null;
  archived: Session[];
  tasks: Task[];
  failActive: boolean;
  failArchived: boolean;
  schedules: Schedule[];
  schedule: Schedule;
  runs: ScheduleRun[];
  workingTrees: WorkingTree[];
  serveGit: boolean;
  sideChatCatalog: boolean;
} = {
  sessions: [],
  activeOverride: null,
  archived: [],
  tasks: [],
  failActive: false,
  failArchived: false,
  schedules: [],
  schedule: makeSchedule(),
  runs: [],
  workingTrees: [],
  serveGit: false,
  sideChatCatalog: false,
};

const requests: Array<{ method: string; url: string }> = [];
/** Canonical Inbox rows for the boot router: list, detail and read/unread all
 *  serve the SAME row per id so a mark-read can never morph the item's
 *  kind/target/display. Populated by deliverInboxSync, reset per case. */
const inboxRows = new Map<string, InboxItemPublic>();
const eventsHold: { current: Promise<void> } = { current: Promise.resolve() };
let releaseEvents = (): void => {};
const gitHold: { current: Promise<void> } = { current: Promise.resolve() };
let releaseGit = (): void => {};

function holdGitLoads(): void {
  gitHold.current = new Promise(resolve => {
    releaseGit = () => {
      releaseGit = () => {};
      resolve();
    };
  });
}

function releaseGitLoads(): void {
  releaseGit();
  gitHold.current = Promise.resolve();
}
const activeHold: { current: Promise<void> } = { current: Promise.resolve() };
let releaseActive = (): void => {};
let activeListResponses = 0;

function holdActiveLoads(): void {
  activeHold.current = new Promise(resolve => {
    releaseActive = () => {
      releaseActive = () => {};
      resolve();
    };
  });
}

function releaseActiveLoads(): void {
  releaseActive();
  activeHold.current = Promise.resolve();
}
const screenshotListeners = new Set<(capture: GianScreenshotCapture) => void>();

function session(overrides: Partial<Session>): Session {
  return sessionContractFixture({ workspace_id: workspace.id, ...overrides });
}

function target(sessionId: string, turn = 1): GianDesktopNavigationTarget {
  return { type: 'session', sessionId, turn, kind: 'turn-completed' };
}

function sameTarget(left: GianDesktopNavigationTarget, right: GianDesktopNavigationTarget): boolean {
  if (left.type !== 'session' || right.type !== 'session') return false;
  return left.sessionId === right.sessionId && left.turn === right.turn && left.kind === right.kind;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installNavigation(initial: GianDesktopNavigationTarget | null) {
  let pending = initial;
  const listeners = new Set<(next: GianDesktopNavigationTarget) => void>();
  const acks: GianDesktopNavigationTarget[] = [];
  let readyCalls = 0;
  return {
    acks,
    get readyCalls() { return readyCalls; },
    api: {
      ready: async () => {
        readyCalls += 1;
        return pending;
      },
      acknowledge: async (next: GianDesktopNavigationTarget) => {
        if (!pending || !sameTarget(pending, next)) return false;
        acks.push(next);
        pending = null;
        return true;
      },
      onTarget: (listener: (next: GianDesktopNavigationTarget) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    push(next: GianDesktopNavigationTarget) {
      pending = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}

const screenshotApi: GianScreenshotApi = {
  setTarget: async () => true,
  start: async () => ({ ok: true }),
  getState: async () => ({ shortcut: '', shortcutRegistered: false, capturing: false }),
  getPreferences: async () => ({ hideMainWindowDuringCapture: false }),
  setPreferences: async preferences => preferences,
  onCaptured: listener => {
    screenshotListeners.add(listener);
    return () => { screenshotListeners.delete(listener); };
  },
  onError: () => () => undefined,
};

function emitScreenshot(sessionId: string, label: string): void {
  const capture = {
    id: 'cap-1',
    target: { kind: 'session' as const, sessionId, label },
    filename: 'shot.png',
    mime: 'image/png' as const,
    bytes: new Uint8Array([1, 2, 3]),
  };
  for (const listener of screenshotListeners) listener(capture);
}

function attr(name: string): string | null {
  return screen.getByTestId('app-shell').getAttribute(name);
}

function sessionListGets(): number {
  return requests.filter(item => item.method === 'GET' && item.url === '/api/sessions').length;
}

function emitSync(): void {
  const socket = getMockWebSockets()[0]!;
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = world.sessions;
  sync.tasks = world.tasks;
  socket.fakeMessage(sync);
}

function plantStoredFork(sessionId: string, sequence: number | null): void {
  const body: { sessionId: string; runId: string; sequence?: number } = {
    sessionId,
    runId: 'run-fork',
  };
  if (sequence != null) body.sequence = sequence;
  sessionStorage.setItem(FORK_NAVIGATION_STORAGE_KEY, JSON.stringify(body));
  reloadNavigationIntentClock();
}

async function expectOpenSession(sessionId: string, name: string): Promise<void> {
  await waitFor(() => {
    expect(document.querySelector('.pane.focused [data-testid="chat-head-title"] h2')?.textContent).toBe(name);
  });
  expect(document.querySelector('.composer-bar')).not.toBeNull();
  await waitFor(() => {
    expect(requests.some(item => item.method === 'GET' && item.url.startsWith(`/api/sessions/${sessionId}/events`))).toBe(true);
    const subscribed = getMockWebSockets()[0]!
      .parsedSent<{ type: string; session_id?: string | null }>()
      .filter(frame => frame.type === 'events:subscribe');
    expect(subscribed.at(-1)?.session_id).toBe(sessionId);
  });
}

/** The IDE shell (0.7.0): the activity bar picks a view; Settings opens as
 *  a tab whose own list leads with Agents. */
/** Settings is on the rail (v0.8.4). */
async function openSettings(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  // From inside Settings the shortcut: a second click would hide its list.
  const item = await screen.findByTestId('topbar-scope-settings');
  if (item.getAttribute('aria-expanded') === 'true') await user.keyboard('{Meta>},{/Meta}');
  else await user.click(item);
}

/** The rail switches between IM, Bots and Files, and Settings hosts
 *  Automations, Agents, and Connectors. */
async function showSidebarView(user: ReturnType<typeof userEvent.setup>, view: string): Promise<void> {
  if (screen.queryByTestId('ide-sidebar')?.getAttribute('data-view') === view) return;
  if (view === 'messages') {
    await user.click(await screen.findByTestId('topbar-scope-im'));
    return;
  }
  if (view === 'files') { await user.keyboard('{Meta>}1{/Meta}'); return; }
  if (view === 'changes') { await user.keyboard('{Meta>}2{/Meta}'); return; }
  if (view === 'history') { await user.keyboard('{Meta>}3{/Meta}'); return; }
  throw new Error(`Unsupported legacy sidebar view: ${view}`);
}

async function openSection(
  user: ReturnType<typeof userEvent.setup>,
  section: 'timer' | 'agents' | 'settings' | 'chats',
): Promise<void> {
  if (section === 'agents') {
    await openSettings(user);
    await user.click(await screen.findByTestId('settings8-nav-agents'));
    return;
  }
  if (section === 'timer') {
    await openSettings(user);
    await user.click(await screen.findByTestId('settings8-nav-automations'));
    return;
  }
  if (section === 'settings') { await openSettings(user); return; }
  if (section === 'chats') {
    if (screen.queryByTestId('settings-back')) {
      await user.click(screen.getByTestId('settings-back'));
    }
    await showSidebarView(user, 'messages');
  }
}

/** The conversation menu (the title's caret) holds "New Side Chat"; it is
 *  greyed until the side chat catalog has loaded. */
async function openSideChatFromMenu(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await waitFor(async () => {
    const title = document.querySelector<HTMLElement>('.pane.focused [data-testid="chat-head-title"]');
    expect(title).not.toBeNull();
    fireEvent.click(title!);
    const item = await screen.findByRole('menuitem', { name: 'New Side Chat' });
    if ((item as HTMLButtonElement).disabled) {
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      throw new Error('side chat not available yet');
    }
  });
  await user.click(screen.getByRole('menuitem', { name: 'New Side Chat' }));
}

/** History: ⌘[ and ⌘] (no visible back/forward buttons in the IDE shell). */
async function goBack(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.keyboard('{Meta>}[[{/Meta}');
}
async function goForward(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.keyboard('{Meta>}]{/Meta}');
}

async function boot(navigation: ReturnType<typeof installNavigation>): Promise<void> {
  window.gianDesktop = { navigation: navigation.api, screenshot: screenshotApi };
  mockFetch(async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    requests.push({ method, url });
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') {
      const sync = stateSyncFixture();
      sync.config.locale = 'en';
      return json(sync.config);
    }
    if (url === '/api/agents' || url === '/api/agents?refresh=1') return json({ agents: [] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/workspaces') return json([workspace]);
    if (url === '/api/tasks') return json(world.tasks);
    if (url === '/api/working_trees' || url.startsWith('/api/working_trees?')) return json(world.workingTrees);
    if (world.serveGit && url === `/api/workspaces/${workspace.id}/repo-info`) {
      await gitHold.current;
      return json(navigationRepo);
    }
    if (world.serveGit && url === `/api/workspaces/${workspace.id}/branches`) {
      await gitHold.current;
      return json(navigationBranches);
    }
    if (world.serveGit && url === `/api/workspaces/${workspace.id}/trees`) {
      await gitHold.current;
      return json(navigationTrees);
    }
    if (url === '/api/proxy/codex/capabilities') {
      if (!world.sideChatCatalog) return json({ error: 'missing' }, 404);
      return json({ actions: [{ id: 'sidechat.create', supported: true }] });
    }
    if (url === '/api/sessions' && method === 'GET') {
      await activeHold.current;
      activeListResponses += 1;
      if (world.failActive) return json({ error: 'unavailable' }, 500);
      return json(world.activeOverride ?? world.sessions);
    }
    if (url === '/api/sessions?archived=true') {
      if (world.failArchived) return json({ error: 'unavailable' }, 500);
      return json(world.archived);
    }
    const inboxMutation = /^\/api\/inbox\/([^/]+)\/(read|unread)$/.exec(url);
    if (inboxMutation && method === 'POST') {
      const row = inboxRows.get(inboxMutation[1]!);
      const body = init?.body ? JSON.parse(String(init.body)) as { generation?: number } : {};
      if (!row || row.generation !== body.generation) {
        return json({ error: 'stale', message: 'generation moved' }, 409);
      }
      // Canonical read/unread mutate ONLY the read state (+ a revision bump);
      // the row's kind/target/display/actions/generation never move.
      const updated: InboxItemPublic = {
        ...row,
        revision: row.revision + 1,
        unread: inboxMutation[2] === 'unread',
        read_at: inboxMutation[2] === 'read' ? '2026-10-12T06:00:00.000Z' : null,
      };
      inboxRows.set(row.id, updated);
      return json(updated);
    }
    const inboxDetail = /^\/api\/inbox\/([^/]+)$/.exec(url);
    if (inboxDetail && method === 'GET') {
      const row = inboxRows.get(inboxDetail[1]!);
      return row ? json(row) : json({ error: 'not_found' }, 404);
    }
    if (url === '/api/inbox' || url.startsWith('/api/inbox?')) {
      const closedOnly = url.includes('status=closed');
      const rows = [...inboxRows.values()]
        .filter(row => closedOnly ? row.status !== 'pending' : row.status === 'pending');
      return json({ items: rows, next_cursor: null, pending_count: rows.length, inbox_revision: 10 });
    }
    if (url.includes('/events')) {
      await eventsHold.current;
      return json({ events: [], nextCursor: null, hasMore: false });
    }
    if (url.includes('/attachments') && method === 'POST') {
      return json({ path: 'shot.png', name: 'shot.png', size: 3, mime: 'image/png' });
    }
    if (url.startsWith('/api/schedules/sch-1/runs')) return json({ runs: world.runs, next_cursor: null });
    if (url === '/api/schedules/sch-1') return json(world.schedule);
    if (url.startsWith('/api/schedules/sch-2')) return json({ error: { code: 'SCHEDULE_NOT_FOUND', message: 'schedule: not found', retryable: false } }, 404);
    if (url.startsWith('/api/schedules/sch-9')) return json(url.includes('/runs') ? { runs: [], next_cursor: null } : makeSchedule({ id: 'sch-9', name: 'Weekly digest' }));
    if (url.startsWith('/api/schedules')) return json({ schedules: world.schedules, next_cursor: null });
    if (url === '/api/proxies') {
      return json({
        proxies: [],
        catalog: { source: { id: null, sequence: null, state: 'empty', error: null }, items: [] },
      });
    }
    if (url.startsWith('/api/search')) {
      const query = new URL(url, 'http://gian.local').searchParams.get('q') ?? '';
      if (query.includes('gian-dev-release-0-6-7')) return json(worktreeSearchPage());
      return json({
        results: [],
        next_cursor: null,
        coverage: { state: 'ready', complete: true, indexed: 0, pending: 0 },
      });
    }
    return json({ error: `Unexpected fixture request: ${method} ${url}` }, 404);
  });
  render(<App />);
  await screen.findByTestId('app-shell');
  await waitFor(() => expect(navigation.readyCalls).toBeGreaterThan(0));
  await act(async () => { await Promise.resolve(); });
}

async function deliverSync(): Promise<void> {
  await waitFor(() => expect(getMockWebSockets().length).toBeGreaterThan(0));
  const socket = getMockWebSockets()[0]!;
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = world.sessions;
  sync.tasks = world.tasks;
  act(() => {
    socket.fakeOpen();
    socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' });
    socket.fakeMessage(sync);
  });
}

function sideChatRecord(id: string, parentSessionId: string): SideChatInfo {
  return {
    id,
    parent_session_id: parentSessionId,
    ordinal: 1,
    name: null,
    stream_id: `stream-${id}`,
    state: 'idle',
    status: 'open',
    anchor: { type: 'turn', turn_id: 't_parent', source_turn_id: 'provider-turn-parent' },
    session_config: {},
    last_error: null,
    uncertain_turn_id: null,
    events: [],
    user_inputs: [],
    created_at: '2026-08-20T08:00:00.000Z',
    updated_at: '2026-08-20T08:00:00.000Z',
  } as unknown as SideChatInfo;
}

/** A state_sync whose sidechats set wholesale-replaces the read model. */
function deliverSideChats(sidechats: SideChatInfo[]): void {
  const socket = getMockWebSockets()[0]!;
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = world.sessions;
  sync.tasks = world.tasks;
  sync.sidechats = sidechats as unknown as StateSyncMessage['sidechats'];
  act(() => {
    socket.fakeMessage(sync);
  });
}

describe('P1a session navigation entries', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetPreviewForTests();
    __resetSessionSidesForTests();
    // Navigation coverage, not the main-page guide (getting-started.test.tsx).
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    // Sessions are listed in Bots & Sessions (M8: no 0.7 Messages list).
    startOnBots();
    requests.length = 0;
    inboxRows.clear();
    world.sessions = [];
    world.activeOverride = null;
    world.archived = [];
    world.tasks = [task];
    world.failActive = false;
    world.failArchived = false;
    activeListResponses = 0;
    activeHold.current = Promise.resolve();
    releaseActive = () => {};
    sessionStorage.clear();
    resetNavigationIntentSequence();
    __resetFeedback();
    world.schedules = [];
    world.schedule = makeSchedule();
    world.runs = [];
    world.workingTrees = [];
    world.serveGit = false;
    world.sideChatCatalog = false;
    releaseGitLoads();
    clearComposerCapabilityCaches();
    screenshotListeners.clear();
    eventsHold.current = Promise.resolve();
    releaseEvents = () => {};
  });

  afterEach(() => {
    releaseActiveLoads();
    releaseEvents();
    releaseGitLoads();
    clearComposerCapabilityCaches();
    sessionStorage.clear();
    __resetFeedback();
    delete window.gianDesktop;
  });

  it('holds a notification that arrives before the session snapshot and opens it once', async () => {
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    world.sessions = [bound];
    const navigation = installNavigation(target('bound', 4));
    await boot(navigation);

    expect(navigation.acks).toHaveLength(0);
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-session-id')).toBe('');

    await deliverSync();

    await waitFor(() => expect(attr('data-session-id')).toBe('bound'));
    expect(attr('data-mode')).toBe('sessions');
    expect(navigation.acks).toHaveLength(1);
    expect(navigation.acks[0]).toMatchObject({ type: 'session', sessionId: 'bound', turn: 4 });
  });

  it('lets a newer click replace an older ready target that is still waiting', async () => {
    world.sessions = [
      session({ id: 'alpha', name: 'Alpha' }),
      session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' }),
    ];
    const navigation = installNavigation(target('alpha', 1));
    await boot(navigation);
    navigation.push(target('bound', 2));
    await act(async () => { await Promise.resolve(); });
    expect(navigation.acks).toHaveLength(0);

    await deliverSync();

    await waitFor(() => expect(attr('data-session-id')).toBe('bound'));
    expect(attr('data-mode')).toBe('sessions');
    expect(navigation.acks.map(item => item.type === 'session' ? item.sessionId : item.type)).toEqual(['bound']);
  });

  it('opens a notification in Messages after history steps back from Agents and Settings', async () => {
    const user = userEvent.setup();
    world.sessions = [
      session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' }),
      session({ id: 'loose', name: 'Loose' }),
    ];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    // One Messages list (0.7.0): a repo chat opened in Repos (from a page
    // with no list choice) and chosen there again records Repos.
    await openSection(user, 'agents');
    await waitFor(() => expect(attr('data-mode')).toBe('agents'));
    navigation.push(target('loose'));
    await waitFor(() => expect(attr('data-mode')).toBe('sessions'));
    await user.click(await sessionRow('loose'));
    await waitFor(() => expect(attr('data-explicit-list')).toBe('sessions'));
    // Back through Agents to Settings, the first place there was.
    await goBack(user);
    await waitFor(() => expect(attr('data-mode')).toBe('agents'));
    await goBack(user);
    await waitFor(() => expect(attr('data-mode')).toBe('settings'));
    await goBack(user);
    expect(screen.getByTestId('topbar-back')).toBeDisabled();
    expect(attr('data-mode')).toBe('settings');

    navigation.push(target('bound'));
    await waitFor(() => expect(attr('data-session-id')).toBe('bound'));
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-explicit-list')).toBe('sessions');
  });

  it('opens from Agents into Messages when no list choice was recorded', async () => {
    const user = userEvent.setup();
    world.sessions = [session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'agents');
    await waitFor(() => expect(attr('data-mode')).toBe('agents'));
    expect(attr('data-explicit-list')).toBe('');

    navigation.push(target('bound'));
    await waitFor(() => expect(attr('data-session-id')).toBe('bound'));
    expect(attr('data-mode')).toBe('sessions');
  });

  it('changes the session and leaves the page in one step', async () => {
    const user = userEvent.setup();
    world.sessions = [session({ id: 'bound', name: 'Bound' })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'agents');
    await waitFor(() => expect(attr('data-mode')).toBe('agents'));

    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(`${attr('data-session-id')} ${attr('data-mode')}`));
    watch.observe(screen.getByTestId('app-shell'), { attributes: true });
    onTestFinished(() => watch.disconnect());
    navigation.push(target('bound'));
    await waitFor(() => expect(attr('data-mode')).toBe('sessions'));
    expect(seen).not.toContain('bound agents');
  });

  it('keeps selection for a missing session and opens an archived notification read-only', async () => {
    const user = userEvent.setup();
    const keep = session({ id: 'keep', name: 'Keep' });
    world.sessions = [keep];
    world.archived = [session({ id: 'old', name: 'Old', archived: 1 })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await waitFor(() => expect(attr('data-session-id')).toBe('keep'));

    navigation.push(target('gone'));
    await waitFor(() => expect(navigation.acks).toHaveLength(1));
    expect(await screen.findByText('That session is no longer available.')).toBeInTheDocument();
    expect(attr('data-session-id')).toBe('keep');
    expect(attr('data-mode')).toBe('sessions');
    expect(screen.queryByTestId('bots8-session:gone')).not.toBeInTheDocument();

    navigation.push(target('old'));
    await waitFor(() => expect(navigation.acks).toHaveLength(2));
    expect(await screen.findByTestId('archived-readonly-banner')).toBeInTheDocument();
    expect(attr('data-session-id')).toBe('old');
    expect(attr('data-mode')).toBe('sessions');
    expect(screen.queryByTestId('bots8-session:old')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(requests.some(item => item.method !== 'GET' && item.url.startsWith('/api/sessions/old'))).toBe(false);

    // Archiving never ends a conversation: Continue restores it in place.
    await user.click(screen.getByTestId('archived-continue'));
    await waitFor(() => expect(getMockWebSockets()[0]!.parsedSent<{ type: string; session_id?: string; archived?: boolean }>()
      .some(frame => frame.type === 'session:archive' && frame.session_id === 'old' && frame.archived === false)).toBe(true));
  });

  it('does not acknowledge a session when the archive lookup fails', async () => {
    const user = userEvent.setup();
    world.sessions = [session({ id: 'keep', name: 'Keep' })];
    world.failArchived = true;
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await waitFor(() => expect(attr('data-session-id')).toBe('keep'));

    navigation.push(target('gone'));
    await waitFor(() => {
      expect(requests.some(item => item.url === '/api/sessions?archived=true')).toBe(true);
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(navigation.acks).toHaveLength(0);
    expect(screen.queryByText('That session is no longer available.')).not.toBeInTheDocument();
    expect(screen.queryByText('That session is archived.')).not.toBeInTheDocument();
    expect(attr('data-session-id')).toBe('keep');
    expect(attr('data-mode')).toBe('sessions');

    world.failArchived = false;
    await deliverSync();
    await waitFor(() => expect(navigation.acks).toHaveLength(1));
    expect(await screen.findByText('That session is no longer available.')).toBeInTheDocument();
    expect(attr('data-session-id')).toBe('keep');
    expect(attr('data-mode')).toBe('sessions');
  });

  it('does not acknowledge a session lookup that failed to load', async () => {
    const user = userEvent.setup();
    world.sessions = [session({ id: 'keep', name: 'Keep' })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await waitFor(() => expect(attr('data-session-id')).toBe('keep'));

    world.failActive = true;
    const before = requests.filter(item => item.url === '/api/sessions').length;
    navigation.push(target('gone'));
    await waitFor(() => {
      expect(requests.filter(item => item.url === '/api/sessions').length).toBeGreaterThan(before);
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(navigation.acks).toHaveLength(0);
    expect(attr('data-session-id')).toBe('keep');

    world.failActive = false;
    await deliverSync();
    await waitFor(() => expect(navigation.acks).toHaveLength(1));
    expect(attr('data-session-id')).toBe('keep');
    expect(attr('data-mode')).toBe('sessions');
  });

  it('keeps the command palette and the next-session shortcut on the current page', async () => {
    const user = userEvent.setup();
    world.sessions = [
      session({ id: 'alpha', name: 'Alpha' }),
      session({ id: 'beta', name: 'Beta' }),
    ];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('alpha'));
    await waitFor(() => expect(attr('data-session-id')).toBe('alpha'));

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
    });
    await user.click(await screen.findByRole('button', { name: /Beta/ }));
    await waitFor(() => expect(attr('data-session-id')).toBe('beta'));
    expect(attr('data-mode')).toBe('sessions');

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true,
      }));
    });
    await waitFor(() => expect(attr('data-session-id')).toBe('alpha'));
    expect(attr('data-mode')).toBe('sessions');
  });

  it('returns a screenshot to the session on the current page', async () => {
    const user = userEvent.setup();
    world.sessions = [
      session({ id: 'alpha', name: 'Alpha' }),
      session({ id: 'beta', name: 'Beta' }),
    ];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('alpha'));
    await waitFor(() => expect(attr('data-session-id')).toBe('alpha'));

    act(() => { emitScreenshot('beta', 'Beta'); });
    await waitFor(() => expect(attr('data-session-id')).toBe('beta'));
    expect(attr('data-mode')).toBe('sessions');
  });

  it('opens a Timer conversation and a scheduled run without dropping the run focus', async () => {
    const user = userEvent.setup();
    // Keep history pending so a missing run row does not consume the focus.
    eventsHold.current = new Promise(resolve => { releaseEvents = resolve; });
    world.sessions = [session({ id: 'session-1', name: 'Release watch' })];
    world.schedules = [makeSchedule()];
    world.schedule = makeSchedule();
    world.runs = [makeRun()];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'timer');
    await user.click(await screen.findByTestId('auto8-row-sch-1'));
    await user.click(await screen.findByTestId('auto8-open-target'));
    await waitFor(() => expect(attr('data-session-id')).toBe('session-1'));
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-schedule-focus')).toBe('');
    // It shows in Bots, and Back returns to the automation.
    expect(screen.getByTestId('topbar-scope-bots')).toHaveAttribute('aria-current', 'page');
    await goBack(user);
    expect(await screen.findByTestId('auto8-detail')).toHaveTextContent(makeSchedule().name);

    await user.click(await screen.findByTestId('auto8-row-sch-1'));
    await user.click(await screen.findByTestId('auto8-tab-runs'));
    await user.click(await screen.findByTestId('auto8-open-run-run-1'));
    await waitFor(() => expect(attr('data-schedule-focus')).toBe('session-1:run-1'));
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-session-id')).toBe('session-1');
  });

  it('an automation’s unsaved edits stay while another view is on screen, and over another automation', async () => {
    const user = userEvent.setup();
    world.schedules = [makeSchedule()];
    world.schedule = makeSchedule();
    world.runs = [makeRun()];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    const link = (scheduleId: string) => act(() => navigation.push({ type: 'schedule', scheduleId } as never));
    link('sch-1');
    await user.click(await screen.findByTestId('auto8-title-menu'));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit…' }));
    const name = async () => screen.findByTestId<HTMLInputElement>('schedule-field-name');
    await user.type(await name(), ' at noon');
    for (const id of ['im', 'agents', 'settings']) {
      await user.click(screen.getByTestId(`topbar-scope-${id}`));
      expect(screen.getByTestId('page-automations')).not.toBeVisible();
      // Nothing asks on the way to another view or back.
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await user.click(screen.getByTestId('topbar-scope-automations'));
      expect(screen.getByTestId('page-automations')).toBeVisible();
      expect((await name()).value).toBe(`${makeSchedule().name} at noon`);
    }
    link('sch-2');
    // Another one is picked in the list: the form is still about the first.
    await waitFor(() => expect(screen.getByTestId('auto8-detail')).toHaveTextContent('schedule: not found'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect((await name()).value).toBe(`${makeSchedule().name} at noon`);
    expect(screen.getAllByTestId('page-automations')).toHaveLength(1);
  });

  describe('Agents, Automations and Connectors on the rail', () => {
    const go = (id: string) => screen.getByTestId(`topbar-scope-${id}`);
    const sidebar = () => screen.getByTestId('ide-sidebar');
    const marked = () => [...document.querySelectorAll<HTMLElement>('.rail-go[aria-current]')].map(item => item.dataset.testid);
    const start = async (saved: Record<string, unknown> | null = null) => {
      world.sessions = [session({ id: 'session-1', name: 'Release watch' })];
      world.schedules = [makeSchedule(), makeSchedule({ id: 'sch-9', name: 'Weekly digest' })];
      world.schedule = makeSchedule();
      world.runs = [makeRun()];
      if (saved) localStorage.setItem('gian.ide.layout.v1', JSON.stringify({ views: {}, view: 'im', ...saved }));
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      return navigation;
    };

    it.each([['agents', 'Agents', 'Add Agent'], ['automations', 'Automations', 'New automation'], ['connectors', 'Connectors', 'Add connector']] as const)('%s: its list is in the sidebar, the details in the main pane, without a tab', async (id, title, add) => {
      const user = userEvent.setup();
      await start();
      await user.click(go(id));
      expect(marked()).toEqual([`topbar-scope-${id}`]);
      expect(within(sidebar()).getByTestId('sidebar-title')).toHaveTextContent(title);
      const list = within(sidebar()).getByTestId('page-list');
      await waitFor(() => expect(within(list).getByRole('navigation')).toBeInTheDocument());
      expect(within(sidebar()).getByRole('button', { name: add })).toHaveClass('side-new');
      const page = screen.getByTestId(`page-${id}`);
      expect(page.contains(list)).toBe(false);
      // Beside the list the page has only the parts of what is open.
      for (const parts of within(page).queryAllByRole('navigation')) expect(parts).toHaveClass('content-tabs');
      expect(screen.queryByTestId('settings-back')).toBeNull();
      expect(screen.queryByTestId('window-tabs')).toBeNull();
      // The sidebar's switch, like every item.
      await user.click(go(id));
      expect(screen.queryByTestId('ide-sidebar')).toBeNull();
      expect(page).toBeVisible();
      expect(marked()).toEqual([`topbar-scope-${id}`]);
      await user.click(go(id));
      await waitFor(() => expect(within(screen.getByTestId('page-list')).getByRole('navigation')).toBeInTheDocument());
    });

    it('the same page in Settings keeps Settings’ list, and Settings is marked', async () => {
      const user = userEvent.setup();
      await start();
      await user.click(go('automations'));
      await screen.findByTestId('auto8-row-sch-9');
      await user.click(go('settings'));
      await user.click(await screen.findByTestId('settings8-nav-automations'));
      const row = await screen.findByTestId('auto8-row-sch-9');
      expect(screen.getByTestId('page-settings').contains(row)).toBe(true);
      expect(screen.queryByTestId('page-list')).toBeNull();
      expect(marked()).toEqual(['topbar-scope-settings']);
      // The way back over its list knows where it was opened from.
      expect(screen.getByTestId('settings-back')).toHaveTextContent('to Automations');
      await user.click(screen.getByTestId('settings-back'));
      expect(marked()).toEqual(['topbar-scope-automations']);
    });

    it('what is picked is a place: Back and Forward go through it, and a restart comes back to it', async () => {
      const user = userEvent.setup();
      await start();
      await user.click(go('automations'));
      const picked = (id: string) => waitFor(() => expect(screen.getByTestId(`auto8-row-${id}`)).toHaveAttribute('aria-current', 'page'));
      await picked('sch-1');
      await user.click(screen.getByTestId('auto8-row-sch-9'));
      await picked('sch-9');
      await user.click(go('connectors'));
      expect(marked()).toEqual(['topbar-scope-connectors']);
      await goBack(user);
      await picked('sch-9');
      await goBack(user);
      await picked('sch-1');
      await goBack(user);
      expect(screen.queryByTestId('page-automations')).toBeNull();
      await goForward(user);
      await goForward(user);
      await picked('sch-9');
      expect(screen.getByTestId('topbar-scope-automations')).toHaveAttribute('aria-current', 'page');
      // From another view to where it was left.
      await user.click(go('im'));
      await user.click(go('automations'));
      await picked('sch-9');
    });

    it('a session opened from one is shown in Bots, and Back returns to the page', async () => {
      const user = userEvent.setup();
      await start();
      await user.click(go('automations'));
      await user.click(await screen.findByTestId('auto8-open-target'));
      await waitFor(() => expect(marked()).toEqual(['topbar-scope-bots']));
      await goBack(user);
      await waitFor(() => expect(marked()).toEqual(['topbar-scope-automations']));
      expect(screen.getByTestId('page-automations')).toBeVisible();
    });

    it('⌘W leaves the page for what is under it, as it does in Settings', async () => {
      const user = userEvent.setup();
      await start();
      await user.click(go('bots'));
      await user.click(go('agents'));
      await user.keyboard('{Meta>}w{/Meta}');
      expect(marked()).toEqual(['topbar-scope-bots']);
    });

    it('a restart comes back to one, and to a bot’s connector, which had a page in Settings before', async () => {
      await start({ over: ['agents'], pages: { agents: { kind: 'agents' } } });
      expect(marked()).toEqual(['topbar-scope-agents']);
      expect(screen.getByTestId('page-agents')).toBeVisible();
      cleanup();
      await start({ over: ['settings', 'settings-connector'], pages: { 'settings-connector': { kind: 'settings-connector', connectorId: 'bot-1:binding-1', name: 'Slack' } } });
      expect(marked()).toEqual(['topbar-scope-connectors']);
      expect(screen.getByTestId('page-connectors')).toBeVisible();
      expect(screen.queryByTestId('settings-back')).toBeNull();
    });

    it('one that waits behind another has no list in the sidebar', async () => {
      const user = userEvent.setup();
      await start();
      await user.click(go('automations'));
      await user.click(await screen.findByTestId('auto8-new-button'));
      await user.type(await screen.findByTestId('auto8-new-name'), 'Tea');
      await user.click(go('connectors'));
      await waitFor(() => expect(within(screen.getByTestId('page-list')).getAllByRole('navigation')).toHaveLength(1));
      expect(within(sidebar()).getAllByRole('button', { name: /^(New automation|Add connector)$/ })).toHaveLength(1);
      expect(screen.queryByTestId('auto8-new-name')).toBeNull();
      await user.click(go('automations'));
      expect(screen.getByTestId<HTMLInputElement>('auto8-new-name').value).toBe('Tea');
    });

    it('a connector somebody is adding waits while another page is on screen', async () => {
      const user = userEvent.setup();
      await start();
      await user.click(go('connectors'));
      await user.click(await screen.findByRole('button', { name: 'Add connector' }));
      await user.type(await screen.findByTestId('conn8-add-name'), 'Builds');
      await user.click(go('automations'));
      expect(screen.queryByTestId('conn8-add')).toBeNull();
      await user.click(go('connectors'));
      expect(screen.getByTestId<HTMLInputElement>('conn8-add-name').value).toBe('Builds');
      await user.keyboard('{Escape}');
      await user.click(screen.getByTestId('dialog-discard-ok'));
      expect(screen.queryByTestId('conn8-add')).toBeNull();
    });

    it('Esc in another view is not for the form that waits in one', async () => {
      const user = userEvent.setup();
      await start();
      await user.click(go('automations'));
      await user.click(await screen.findByTestId('auto8-new-button'));
      await user.type(await screen.findByTestId('auto8-new-name'), 'Tea');
      await user.click(go('im'));
      await user.keyboard('{Escape}');
      await user.click(go('automations'));
      expect(screen.getByTestId<HTMLInputElement>('auto8-new-name').value).toBe('Tea');
      await user.keyboard('{Escape}');
      await user.click(screen.getByTestId('dialog-discard-ok'));
      expect(screen.queryByTestId('auto8-new-name')).toBeNull();
    });
  });

  it('opens an automation inside Settings › Automations and shows its detail', async () => {
    const user = userEvent.setup();
    world.sessions = [session({ id: 'session-1', name: 'Release watch' })];
    world.schedules = [makeSchedule()];
    world.schedule = makeSchedule();
    world.runs = [makeRun()];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    expect(screen.queryByTestId('sidebar-more')).toBeNull();
    await openSection(user, 'timer');
    await user.click(await screen.findByTestId('auto8-row-sch-1'));
    expect(await screen.findByTestId('auto8-detail')).toHaveTextContent(makeSchedule().name);
    expect(await screen.findByTestId('auto8-open-target')).toBeInTheDocument();
  });

  it('⌘1 shows Files, and a click on its item folds its sidebar; no overflow menu', async () => {
    const user = userEvent.setup();
    world.sessions = [session({ id: 'session-1', name: 'Release watch' })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    const sidebar = () => screen.queryByTestId('ide-sidebar');
    expect(screen.queryByTestId('sidebar-more')).toBeNull();
    await user.keyboard('{Meta>}1{/Meta}');
    await waitFor(() => expect(sidebar()).toHaveAttribute('data-view', 'files'));
    expect(await screen.findByTestId('files-view')).toBeInTheDocument();
    const files = screen.getByTestId('topbar-scope-files');
    expect(files).toHaveAttribute('aria-current', 'page');
    await user.click(files);
    expect(sidebar()).toBeNull();
    await user.click(files);
    expect(sidebar()).toHaveAttribute('data-view', 'files');
  });

  it('opens Settings from the rail with its sidebar, hides that sidebar with a second click, and leaves Settings for Files', async () => {
    const user = userEvent.setup();
    await boot(installNavigation(null));
    await deliverSync();
    const item = (id: string) => screen.getByTestId(`topbar-scope-${id}`);
    // The top bar is the same node with the same markup, whatever the sidebar does.
    const bar = () => screen.getByTestId('topbar-search').outerHTML + screen.getByTestId('topbar').className + screen.getByTestId('topbar').getAttribute('style');
    const rest = bar();
    await user.click(document.querySelector<HTMLElement>('.ide-rail [aria-current="page"]')!);
    expect(screen.queryByTestId('ide-sidebar')).toBeNull();
    expect(bar()).toBe(rest);
    await user.click(item('settings'));
    expect(await screen.findByTestId('settings8-nav')).toBeInTheDocument();
    expect([item('im'), item('settings')].map(node => node.getAttribute('aria-current'))).toEqual([null, 'page']);
    await user.click(item('settings'));
    expect(screen.queryByTestId('settings8-nav')).toBeNull();
    expect(screen.getByTestId('page-settings')).toBeInTheDocument();
    await user.click(item('files'));
    expect(await screen.findByTestId('files-view')).toBeInTheDocument();
    expect(screen.queryByTestId('page-settings')).toBeNull();
    // The shortcut leaves Settings too.
    await user.click(item('settings'));
    await user.keyboard('{Meta>}1{/Meta}');
    expect(await screen.findByTestId('files-view')).toBeInTheDocument();
    expect(screen.queryByTestId('page-settings')).toBeNull();
  });

  it('shows the Settings › Automations empty state when no automations exist', async () => {
    const user = userEvent.setup();
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'timer');
    expect(await screen.findByTestId('auto8-empty')).toBeInTheDocument();
  });

  it('does not let a slow session lookup reclaim a session the user already opened', async () => {
    const user = userEvent.setup();
    const late = session({ id: 'late', name: 'Late' });
    world.sessions = [
      session({ id: 'alpha', name: 'Alpha' }),
      session({ id: 'beta', name: 'Beta' }),
    ];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    holdActiveLoads();
    const seen = activeListResponses;
    const lookups = requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length;
    navigation.push(target('late'));
    await waitFor(() => {
      expect(requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length)
        .toBeGreaterThan(lookups);
    });
    await user.click(await sessionRow('beta'));
    await waitFor(() => expect(attr('data-session-id')).toBe('beta'));

    world.activeOverride = [...world.sessions, late];
    releaseActiveLoads();
    await waitFor(() => expect(activeListResponses).toBeGreaterThan(seen));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(attr('data-session-id')).toBe('beta');
    expect(attr('data-mode')).toBe('sessions');
  });

  it('lets a desktop click replace an in-app session lookup that is still waiting', async () => {
    const user = userEvent.setup();
    eventsHold.current = new Promise(resolve => { releaseEvents = resolve; });
    const late = session({ id: 'late', name: 'Late' });
    world.sessions = [
      session({ id: 'session-1', name: 'Release watch' }),
      session({ id: 'beta', name: 'Beta' }),
    ];
    world.schedules = [makeSchedule()];
    world.schedule = makeSchedule();
    world.runs = [makeRun({ target_session_id: 'late' })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'timer');
    await user.click(await screen.findByTestId('auto8-row-sch-1'));
    await user.click(await screen.findByTestId('auto8-tab-runs'));
    holdActiveLoads();
    const seen = activeListResponses;
    const lookups = requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length;
    await user.click(await screen.findByTestId('auto8-open-run-run-1'));
    await waitFor(() => {
      expect(requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length)
        .toBeGreaterThan(lookups);
    });

    navigation.push(target('beta'));
    await waitFor(() => expect(attr('data-session-id')).toBe('beta'));
    world.activeOverride = [...world.sessions, late];
    releaseActiveLoads();
    await waitFor(() => expect(activeListResponses).toBeGreaterThan(seen));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(attr('data-session-id')).toBe('beta');
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-schedule-focus')).toBe('');
  });

  it('does not let a slow session lookup reclaim an explicit page change or history step', async () => {
    const user = userEvent.setup();
    const late = session({ id: 'late', name: 'Late' });
    world.sessions = [session({ id: 'alpha', name: 'Alpha' })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('alpha'));
    await waitFor(() => expect(attr('data-session-id')).toBe('alpha'));

    holdActiveLoads();
    const seen = activeListResponses;
    const lookups = requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length;
    navigation.push(target('late'));
    await waitFor(() => {
      expect(requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length)
        .toBeGreaterThan(lookups);
    });
    await openSection(user, 'agents');
    await waitFor(() => expect(attr('data-mode')).toBe('agents'));
    world.activeOverride = [...world.sessions, late];
    releaseActiveLoads();
    await waitFor(() => expect(activeListResponses).toBeGreaterThan(seen));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(attr('data-mode')).toBe('agents');
    expect(attr('data-session-id')).toBe('alpha');

    holdActiveLoads();
    const seenAgain = activeListResponses;
    navigation.push(target('late', 2));
    // Agents is a page under Settings (0.7.0): Back passes through Settings.
    await goBack(user);
    await waitFor(() => expect(attr('data-mode')).toBe('settings'));
    await goBack(user);
    await waitFor(() => expect(attr('data-mode')).toBe('sessions'));
    expect(attr('data-session-id')).toBe('alpha');
    await goForward(user);
    await waitFor(() => expect(attr('data-mode')).toBe('settings'));
    await goForward(user);
    await waitFor(() => expect(attr('data-mode')).toBe('agents'));
    releaseActiveLoads();
    await waitFor(() => expect(activeListResponses).toBeGreaterThan(seenAgain));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(attr('data-mode')).toBe('agents');
    expect(attr('data-session-id')).toBe('alpha');
  });

  it('keeps a scheduled run id when the first session load fails and a later snapshot retries', async () => {
    const user = userEvent.setup();
    eventsHold.current = new Promise(resolve => { releaseEvents = resolve; });
    const late = session({ id: 'late', name: 'Late' });
    world.sessions = [session({ id: 'session-1', name: 'Release watch' })];
    world.schedules = [makeSchedule()];
    world.schedule = makeSchedule();
    world.runs = [makeRun({ target_session_id: 'late' })];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'timer');
    await user.click(await screen.findByTestId('auto8-row-sch-1'));
    await user.click(await screen.findByTestId('auto8-tab-runs'));

    world.failActive = true;
    const before = requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length;
    await user.click(await screen.findByTestId('auto8-open-run-run-1'));
    await waitFor(() => {
      expect(requests.filter(item => item.url === '/api/sessions' && item.method === 'GET').length)
        .toBeGreaterThan(before);
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(attr('data-session-id')).toBe('');
    expect(attr('data-schedule-focus')).toBe('');
    expect(screen.queryByText('That session is no longer available.')).not.toBeInTheDocument();

    world.failActive = false;
    world.activeOverride = [...world.sessions, late];
    await deliverSync();
    await waitFor(() => expect(attr('data-schedule-focus')).toBe('late:run-1'));
    expect(attr('data-session-id')).toBe('late');
    await waitFor(() => expect(attr('data-mode')).toBe('sessions'));
    expect(navigation.acks).toHaveLength(0);
  });

  it('keeps a pending notification ahead of fork recovery in the same snapshot', async () => {
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const forked = session({ id: 'forked', name: 'Forked', type: 'subtask', task_id: 'task-1' });
    world.sessions = [bound, forked];
    world.tasks = [task];
    rememberForkNavigation('forked', 'run-fork');
    const navigation = installNavigation(target('bound', 4));
    await boot(navigation);
    expect(navigation.acks).toHaveLength(0);
    expect(attr('data-session-id')).toBe('');

    await deliverSync();
    await waitFor(() => expect(attr('data-session-id')).toBe('bound'));
    expect(attr('data-mode')).toBe('sessions');
    expect(navigation.acks).toHaveLength(1);
    expect(navigation.acks[0]).toMatchObject({ type: 'session', sessionId: 'bound', turn: 4 });

    await deliverSync();
    await act(async () => { await Promise.resolve(); });
    expect(attr('data-session-id')).toBe('bound');
    expect(attr('data-mode')).toBe('sessions');
  });

  it('opens a recovered fork in Messages when no explicit navigation is waiting', async () => {
    const forked = session({ id: 'forked', name: 'Forked', type: 'subtask', task_id: 'task-1' });
    world.sessions = [forked];
    world.tasks = [task];
    rememberForkNavigation('forked', 'run-fork');
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await waitFor(() => expect(attr('data-session-id')).toBe('forked'));
    expect(attr('data-mode')).toBe('sessions');
    await expectOpenSession('forked', 'Forked');
    expect(navigation.acks).toHaveLength(0);
  });

  it('does not let a later state_sync fork reclaim a session the user already opened', async () => {
    const user = userEvent.setup();
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    world.sessions = [bound];
    world.tasks = [task];
    rememberForkNavigation('fork-a', 'run-fork');
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('bound'));
    await expectOpenSession('bound', 'Bound');

    world.sessions = [bound, fork];
    await deliverSync();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(attr('data-session-id')).toBe('bound');
    expect(attr('data-mode')).toBe('sessions');
    await expectOpenSession('bound', 'Bound');
    expect(requests.some(item => item.url.startsWith('/api/sessions/fork-a/events'))).toBe(false);
  });

  it('does not let a later state_sync fork reclaim an explicit Agents switch', async () => {
    const user = userEvent.setup();
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    world.sessions = [bound];
    world.tasks = [task];
    rememberForkNavigation('fork-a', 'run-fork');
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'agents');
    await screen.findByTestId('agents-view');

    world.sessions = [bound, fork];
    await deliverSync();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId('agents-view')).toBeInTheDocument();
    expect(document.querySelector('.pane.focused [data-testid="chat-head-title"] h2')?.textContent ?? '').not.toBe('Fork A');
    expect(document.querySelector('.composer-bar')).toBeNull();
    expect(requests.some(item => item.url.startsWith('/api/sessions/fork-a/events'))).toBe(false);
    expect(attr('data-mode')).toBe('agents');
    expect(attr('data-session-id')).toBe('');
  });

  it('keeps the focused pane and tabs in place when a background Worker finishes', async () => {
    const user = userEvent.setup();
    const owner = session({ id: 'owner', name: 'Owner chat' });
    const worker = session({ id: 'worker', name: 'Worker', quiet_for_owner: true });
    world.sessions = [owner];
    await boot(installNavigation(null));
    await deliverSync();
    await user.click(await sessionRow('owner'));
    await expectOpenSession(owner.id, 'Owner chat');

    const socket = getMockWebSockets()[0]!;
    act(() => socket.fakeMessage({ type: 'session:created', origin: 'tool-create', session: worker }));
    act(() => socket.fakeMessage({ type: 'session:updated', session: { id: worker.id, status: 'done' } }));
    await expectOpenSession(owner.id, 'Owner chat');
    expect(screen.queryByTestId('tab-chat:worker')).toBeNull();
    expect(requests.some(item => item.url.startsWith('/api/sessions/worker/events'))).toBe(false);
  });

  it('does not let a later session:created fork reclaim a session the user already opened', async () => {
    const user = userEvent.setup();
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    world.sessions = [bound];
    world.tasks = [task];
    rememberForkNavigation('fork-a', 'run-fork');
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('bound'));
    await expectOpenSession('bound', 'Bound');

    const socket = getMockWebSockets()[0]!;
    act(() => {
      socket.fakeMessage({ type: 'session:created', origin: 'session-fork', session: fork });
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(attr('data-session-id')).toBe('bound');
    await expectOpenSession('bound', 'Bound');
    expect(requests.some(item => item.url.startsWith('/api/sessions/fork-a/events'))).toBe(false);
  });

  it('opens a session:created fork in Messages when no newer user intent exists', async () => {
    const parent = session({ id: 'parent', name: 'Parent' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    world.sessions = [parent];
    world.tasks = [task];
    rememberForkNavigation('fork-a', 'run-fork');
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    expect(attr('data-session-id')).toBe('');

    const socket = getMockWebSockets()[0]!;
    act(() => {
      socket.fakeMessage({ type: 'session:created', origin: 'session-fork', session: fork });
    });
    await expectOpenSession('fork-a', 'Fork A');
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-session-id')).toBe('fork-a');
    expect(navigation.acks).toHaveLength(0);
  });

  it('ignores a stale active body and opens the canonical archived row read-only', async () => {
    const user = userEvent.setup();
    const keep = session({ id: 'keep', name: 'Keep', type: 'subtask', task_id: 'task-1' });
    const stale = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-1' });
    world.sessions = [keep];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await expectOpenSession('keep', 'Keep');

    holdActiveLoads();
    const before = sessionListGets();
    navigation.push(target('stale'));
    await waitFor(() => expect(sessionListGets()).toBeGreaterThan(before));
    const socket = getMockWebSockets()[0]!;
    act(() => {
      socket.fakeMessage({ type: 'session:updated', session: { id: 'stale', archived: 1 } });
    });
    world.activeOverride = [keep, stale];
    world.archived = [{ ...stale, archived: 1 }];
    releaseActiveLoads();
    expect(await screen.findByTestId('archived-readonly-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('bots8-session:stale')).not.toBeInTheDocument();
    expect(attr('data-session-id')).toBe('stale');
    expect(attr('data-mode')).toBe('sessions');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(requests.some(item => item.method !== 'GET' && item.url.startsWith('/api/sessions/stale'))).toBe(false);
    expect(navigation.acks).toHaveLength(1);
  });

  it('does not resurrect a session deleted while its list lookup was in flight', async () => {
    const user = userEvent.setup();
    const keep = session({ id: 'keep', name: 'Keep', type: 'subtask', task_id: 'task-1' });
    const stale = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-1' });
    world.sessions = [keep];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await expectOpenSession('keep', 'Keep');

    holdActiveLoads();
    const before = sessionListGets();
    navigation.push(target('stale'));
    await waitFor(() => expect(sessionListGets()).toBeGreaterThan(before));
    const socket = getMockWebSockets()[0]!;
    act(() => {
      socket.fakeMessage({ type: 'session:deleted', session_id: 'stale' });
    });
    world.activeOverride = [keep, stale];
    releaseActiveLoads();
    await waitFor(() => expect(screen.getByText('That session is no longer available.')).toBeInTheDocument());
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    expect(attr('data-session-id')).toBe('keep');
    await expectOpenSession('keep', 'Keep');
    expect(requests.some(item => item.url.startsWith('/api/sessions/stale/events'))).toBe(false);
  });

  it('navigates with the newer ownership when a snapshot updates it before the list body', async () => {
    const user = userEvent.setup();
    const oldTask = { ...task, id: 'task-old', name: 'Old task' };
    const newTask = { ...task, id: 'task-new', name: 'New task' };
    const keep = session({ id: 'keep', name: 'Keep', type: 'subtask', task_id: 'task-1' });
    const staleOld = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-old' });
    const staleNew = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-new' });
    world.sessions = [keep];
    world.tasks = [task, oldTask, newTask];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await expectOpenSession('keep', 'Keep');

    holdActiveLoads();
    const before = sessionListGets();
    navigation.push(target('stale'));
    await waitFor(() => expect(sessionListGets()).toBeGreaterThan(before));
    world.sessions = [keep, staleNew];
    await deliverSync();
    world.activeOverride = [keep, staleOld];
    releaseActiveLoads();
    await expectOpenSession('stale', 'Stale');
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-session-id')).toBe('stale');
    expect(screen.getAllByTestId('bots8-session:stale')).toHaveLength(1);
  });

  it('does not let a stored high-sequence fork reclaim a choice made after reload', async () => {
    const user = userEvent.setup();
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    plantStoredFork('fork-a', 100);
    world.sessions = [bound];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('bound'));
    await expectOpenSession('bound', 'Bound');

    world.sessions = [bound, fork];
    act(() => { emitSync(); });
    await act(async () => { await Promise.resolve(); });
    expect(attr('data-session-id')).toBe('bound');
    await expectOpenSession('bound', 'Bound');
    expect(requests.some(item => item.url.startsWith('/api/sessions/fork-a/events'))).toBe(false);
  });

  it('does not let a stored high-sequence fork reclaim an Agents switch after reload', async () => {
    const user = userEvent.setup();
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    plantStoredFork('fork-a', 100);
    world.sessions = [bound];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'agents');
    await screen.findByTestId('agents-view');

    world.sessions = [bound, fork];
    act(() => { emitSync(); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('agents-view')).toBeInTheDocument();
    expect(document.querySelector('.pane.focused [data-testid="chat-head-title"] h2')?.textContent ?? '').not.toBe('Fork A');
    expect(document.querySelector('.composer-bar')).toBeNull();
    expect(requests.some(item => item.url.startsWith('/api/sessions/fork-a/events'))).toBe(false);
    expect(attr('data-mode')).toBe('agents');
    expect(attr('data-session-id')).toBe('');
  });

  it('still opens a stored fork after reload when the user has not chosen again', async () => {
    const forked = session({ id: 'forked', name: 'Forked', type: 'subtask', task_id: 'task-1' });
    plantStoredFork('forked', 100);
    world.sessions = [forked];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await expectOpenSession('forked', 'Forked');
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-session-id')).toBe('forked');
    expect(navigation.acks).toHaveLength(0);
  });

  it('still opens a legacy fork record that has no sequence', async () => {
    const forked = session({ id: 'forked', name: 'Forked', type: 'subtask', task_id: 'task-1' });
    plantStoredFork('forked', null);
    world.sessions = [forked];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await expectOpenSession('forked', 'Forked');
  });

  it('does not let a legacy fork reclaim a choice made after reload', async () => {
    const user = userEvent.setup();
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    plantStoredFork('fork-a', null);
    world.sessions = [bound];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('bound'));
    await expectOpenSession('bound', 'Bound');

    world.sessions = [bound, fork];
    act(() => { emitSync(); });
    await act(async () => { await Promise.resolve(); });
    await expectOpenSession('bound', 'Bound');
    expect(requests.some(item => item.url.startsWith('/api/sessions/fork-a/events'))).toBe(false);
  });

  it('does not restore a fork that a newer navigation superseded before reload', async () => {
    const user = userEvent.setup();
    const bound = session({ id: 'bound', name: 'Bound', type: 'subtask', task_id: 'task-1' });
    const fork = session({ id: 'fork-a', name: 'Fork A', type: 'subtask', task_id: 'task-1' });
    plantStoredFork('fork-a', 100);
    world.sessions = [bound];
    world.tasks = [task];
    await boot(installNavigation(null));
    await deliverSync();
    await user.click(await sessionRow('bound'));
    await expectOpenSession('bound', 'Bound');
    expect(sessionStorage.getItem(FORK_NAVIGATION_STORAGE_KEY)).toBeNull();

    cleanup();
    resetMockWebSockets();
    reloadNavigationIntentClock();
    world.sessions = [bound, fork];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await sessionRow('fork-a');
    expect(screen.getByTestId('bots8-session:bound')).toBeInTheDocument();
    expect(sessionStorage.getItem(FORK_NAVIGATION_STORAGE_KEY)).toBeNull();
    // The window shows what was open last, not the fork.
    await waitFor(() => expect(attr('data-session-id')).toBe('bound'));
    expect(openTabs()).toEqual(['chat:bound']);
    expect(requests.some(item => item.url.startsWith('/api/sessions/fork-a/events'))).toBe(false);
    expect(navigation.acks).toHaveLength(0);
  });

  it('does not open a session deleted in the same turn as the notification', async () => {
    const user = userEvent.setup();
    const keep = session({ id: 'keep', name: 'Keep', type: 'subtask', task_id: 'task-1' });
    const stale = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-1' });
    world.sessions = [keep, stale];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await expectOpenSession('keep', 'Keep');

    const socket = getMockWebSockets()[0]!;
    act(() => {
      socket.fakeMessage({ type: 'session:deleted', session_id: 'stale' });
      navigation.push(target('stale'));
    });
    await waitFor(() => expect(screen.getByText('That session is no longer available.')).toBeInTheDocument());
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    expect(attr('data-session-id')).toBe('keep');
    await expectOpenSession('keep', 'Keep');
    expect(requests.some(item => item.url.startsWith('/api/sessions/stale/events'))).toBe(false);
    expect(navigation.acks).toHaveLength(1);
  });

  it('opens a session archived in the same turn as the notification read-only', async () => {
    const user = userEvent.setup();
    const keep = session({ id: 'keep', name: 'Keep', type: 'subtask', task_id: 'task-1' });
    const stale = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-1' });
    world.sessions = [keep, stale];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await expectOpenSession('keep', 'Keep');

    const socket = getMockWebSockets()[0]!;
    world.archived = [{ ...stale, archived: 1 }];
    act(() => {
      socket.fakeMessage({ type: 'session:updated', session: { id: 'stale', archived: 1 } });
      navigation.push(target('stale'));
    });
    expect(await screen.findByTestId('archived-readonly-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('bots8-session:stale')).not.toBeInTheDocument();
    expect(attr('data-session-id')).toBe('stale');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(requests.some(item => item.method !== 'GET' && item.url.startsWith('/api/sessions/stale'))).toBe(false);
    expect(navigation.acks).toHaveLength(1);
  });

  it('does not open a session a same-turn snapshot has already removed', async () => {
    const user = userEvent.setup();
    const keep = session({ id: 'keep', name: 'Keep', type: 'subtask', task_id: 'task-1' });
    const stale = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-1' });
    world.sessions = [keep, stale];
    world.tasks = [task];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await expectOpenSession('keep', 'Keep');

    world.sessions = [keep];
    act(() => {
      emitSync();
      navigation.push(target('stale'));
    });
    await waitFor(() => expect(screen.getByText('That session is no longer available.')).toBeInTheDocument());
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    await expectOpenSession('keep', 'Keep');
    expect(requests.some(item => item.url.startsWith('/api/sessions/stale/events'))).toBe(false);
    expect(navigation.acks).toHaveLength(1);
  });

  it('uses the snapshot row when a notification is resumed inside that snapshot', async () => {
    const oldTask = { ...task, id: 'task-old', name: 'Old task' };
    const newTask = { ...task, id: 'task-new', name: 'New task' };
    const staleOld = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-old' });
    const staleNew = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-new' });
    world.sessions = [staleOld];
    world.tasks = [oldTask, newTask];
    holdActiveLoads();
    const navigation = installNavigation(target('stale'));
    await boot(navigation);
    expect(navigation.acks).toHaveLength(0);
    releaseActiveLoads();
    await sessionRow('stale');

    world.sessions = [staleNew];
    await deliverSync();
    await expectOpenSession('stale', 'Stale');
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-session-id')).toBe('stale');
    expect(screen.getAllByTestId('bots8-session:stale')).toHaveLength(1);
    expect(navigation.acks).toHaveLength(1);
  });

  it('opens from a same-turn snapshot instead of the previous render', async () => {
    const user = userEvent.setup();
    const oldTask = { ...task, id: 'task-old', name: 'Old task' };
    const newTask = { ...task, id: 'task-new', name: 'New task' };
    const keep = session({ id: 'keep', name: 'Keep', type: 'subtask', task_id: 'task-1' });
    const staleOld = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-old' });
    const staleNew = session({ id: 'stale', name: 'Stale', type: 'subtask', task_id: 'task-new' });
    world.sessions = [keep, staleOld];
    world.tasks = [task, oldTask, newTask];
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('keep'));
    await expectOpenSession('keep', 'Keep');
    expect(screen.getByTestId('bots8-session:stale')).toBeInTheDocument();

    world.sessions = [keep, staleNew];
    act(() => {
      emitSync();
      navigation.push(target('stale'));
    });
    await expectOpenSession('stale', 'Stale');
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-session-id')).toBe('stale');
    expect(screen.getAllByTestId('bots8-session:stale')).toHaveLength(1);
    expect(navigation.acks).toHaveLength(1);
  });

  async function openFontSizeFromSearch(user: ReturnType<typeof userEvent.setup>): Promise<boolean[]> {
    const scrolledWhileHidden: boolean[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scroll(this: HTMLElement) {
      if (this.id !== 'settings-control-chat.fontSize') return;
      const page = this.closest('[data-testid="settings-page"]');
      scrolledWhileHidden.push(page === null || this.closest('[hidden]') !== null);
    });
    await user.click(screen.getByTestId('topbar-search'));
    const palette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
    await user.type(palette, 'font size');
    await user.click(await screen.findByRole('option', { name: /^Font size/ }));
    return scrolledWhileHidden;
  }

  it('opens Font size in the Settings section after a Timer search, without recording a list choice', async () => {
    const user = userEvent.setup();
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    expect(attr('data-mode')).toBe('sessions');
    expect(attr('data-explicit-list')).toBe('');
    await openSection(user, 'agents');
    await waitFor(() => expect(attr('data-mode')).toBe('agents'));

    try {
      const scrolledWhileHidden = await openFontSizeFromSearch(user);
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      expect(attr('data-explicit-list')).toBe('');
      const control = await waitFor(() => {
        const anchor = document.getElementById('settings-control-chat.fontSize');
        expect(anchor).not.toBeNull();
        return anchor!;
      });
      expect(control!.closest('[data-testid="settings-page"]')).not.toBeNull();
      expect(control!.closest('[hidden]')).toBeNull();
      await waitFor(() => expect(scrolledWhileHidden.length).toBeGreaterThan(0), { timeout: 3000 });
      expect(scrolledWhileHidden.every(concealed => concealed === false)).toBe(true);
    } finally {
      // Unsubscribe mounted components before restoring browser-API mocks.
      cleanup();
      vi.restoreAllMocks();
    }
  });

  async function waitForNavigationTrees(): Promise<void> {
    await waitFor(() => {
      expect(requests.some(item => item.url === '/api/working_trees' || item.url.startsWith('/api/working_trees?'))).toBe(true);
    });
    await act(async () => { await Promise.resolve(); });
  }

  /** The worktree opens as a document in the tab in front. */
  const docInFront = () => frontTab()?.startsWith('doc:') === true;

  function settingsPage(): HTMLElement | null {
    return document.querySelector('[data-testid="settings-page"]');
  }

  function settingsNavItem(label: string): HTMLElement {
    const item = [...document.querySelectorAll('[data-testid^="settings8-nav-"]')].find(node => node.textContent === label);
    if (!(item instanceof HTMLElement)) throw new Error(`missing Settings page ${label}`);
    return item;
  }

  function navigationWorktreeRow(): HTMLElement {
    const row = document.querySelector('[data-wt-id="ws:workspace-nav"]');
    if (!(row instanceof HTMLElement)) throw new Error('missing worktree row');
    return row;
  }

  async function searchNavigationWorktree(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByTestId('topbar-search'));
    const palette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
    await user.type(palette, 'gian-dev-release-0-6-7');
    await user.click(await screen.findByRole('option', { name: /^gian-dev-release-0-6-7/ }));
  }

  function spyWorktreeScrolls(): HTMLElement[] {
    const scrolled: HTMLElement[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scroll(this: HTMLElement) {
      if (this.getAttribute('data-wt-id') === 'ws:workspace-nav') scrolled.push(this);
    });
    return scrolled;
  }

  it('shows the worktree row after a Timer search and scrolls it again when chosen again', async () => {
    world.serveGit = true;
    world.workingTrees = [navigationTree];
    const scrolled = spyWorktreeScrolls();
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      await waitForNavigationTrees();
      await openSection(user, 'agents');
      await waitFor(() => expect(attr('data-mode')).toBe('agents'));
      await searchNavigationWorktree(user);
      await waitFor(() => {
        expect(docInFront()).toBe(true);
        expect(navigationWorktreeRow().textContent).toContain('gian-dev-release-0-6-7');
      });
      expect(attr('data-explicit-list')).toBe('');
      await waitFor(() => expect(scrolled.length).toBeGreaterThan(0));
      expect(scrolled.every(node => node === navigationWorktreeRow())).toBe(true);
      const first = scrolled.length;
      await searchNavigationWorktree(user);
      await waitFor(() => expect(scrolled.length).toBeGreaterThan(first));
      expect(scrolled.at(-1)).toBe(navigationWorktreeRow());
      expect(docInFront()).toBe(true);
    } finally {
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('does not scroll a worktree row that arrives while the sheet is hidden', async () => {
    world.serveGit = true;
    world.workingTrees = [navigationTree];
    world.sessions = [session({ id: 'session-1', name: 'Release watch' })];
    holdGitLoads();
    const scrolled = spyWorktreeScrolls();
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      await waitForNavigationTrees();
      await user.click(await sessionRow('session-1'));
      await waitFor(() => expect(attr('data-session-id')).toBe('session-1'));
      await searchNavigationWorktree(user);
      await waitFor(() => {
        expect(requests.some(item => item.url === `/api/workspaces/${workspace.id}/branches`)).toBe(true);
        expect(docInFront()).toBe(true);
      });
      expect(scrolled).toEqual([]);
      // Back to the conversation the worktree took the tab from.
      await goBack(user);
      await waitFor(() => expect(attr('data-session-id')).toBe('session-1'));
      expect(docInFront()).toBe(false);
      releaseGitLoads();
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); });
      expect(docInFront()).toBe(false);
      expect(scrolled).toEqual([]);
      await searchNavigationWorktree(user);
      await waitFor(() => {
        expect(docInFront()).toBe(true);
        expect(scrolled.length).toBeGreaterThan(0);
      });
      expect(scrolled.every(node => node.getAttribute('data-wt-id') === 'ws:workspace-nav')).toBe(true);
      expect(navigationWorktreeRow().textContent).toContain('gian-dev-release-0-6-7');
    } finally {
      cleanup();
      releaseGitLoads();
      vi.restoreAllMocks();
    }
  });

  it('reveals a worktree hidden behind an open detail panel', async () => {
    world.serveGit = true;
    world.workingTrees = [navigationTree];
    world.sideChatCatalog = true;
    world.sessions = [session({
      id: 'side-host',
      name: 'Side host',
      type: 'subtask',
      task_id: 'task-1',
      available_actions: { 'sidechat.create': { enabled: true } },
    })];
    const scrolled = spyWorktreeScrolls();
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      await waitForNavigationTrees();
      await user.click(await sessionRow('side-host'));
      await expectOpenSession('side-host', 'Side host');
      await searchNavigationWorktree(user);
      await waitFor(() => {
        expect(docInFront()).toBe(true);
        expect(navigationWorktreeRow().textContent).toContain('gian-dev-release-0-6-7');
      });
      await waitFor(() => expect(scrolled.length).toBeGreaterThan(0));
      // Back to the chat, then its side chat opens beside it.
      await goBack(user);
      await openSideChatFromMenu(user);
      await waitFor(() => expect(document.querySelector('[data-testid^="sidechat-tab-"]')).not.toBeNull());
      expect(docInFront()).toBe(false);
      const before = scrolled.length;
      await searchNavigationWorktree(user);
      await waitFor(() => {
        expect(docInFront()).toBe(true);
        expect(scrolled.length).toBeGreaterThan(before);
      });
      expect(navigationWorktreeRow().textContent).toContain('gian-dev-release-0-6-7');
      expect(attr('data-mode')).toBe('sessions');
    } finally {
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('opens a side chat in Panel 2 › Preview, lists it in the menu, and closes it when the record goes', async () => {
    world.sideChatCatalog = true;
    world.sessions = [session({
      id: 'side-host',
      name: 'Side host',
      type: 'subtask',
      task_id: 'task-1',
      available_actions: { 'sidechat.create': { enabled: true } },
    })];
    const user = userEvent.setup();
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('side-host'));
    await expectOpenSession('side-host', 'Side host');
    const chatPane = document.querySelector('.pane.focused')!;

    // "New Side Chat" opens it at once (client-minted id) as a pinned tab
    // in Panel 2 › Preview (0.8 Rev 3), not inside the chat pane.
    await openSideChatFromMenu(user);
    const tab = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-testid^="sidechat-tab-"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const id = tab.dataset.testid!.replace('sidechat-tab-', '');
    expect(chatPane.contains(tab)).toBe(false);
    expect(screen.getByTestId('panel2-preview').contains(tab)).toBe(true);
    expect(document.querySelector('.chat-context-panel')).toBeNull();
    expect(document.querySelector('.sidechat-tabs')).toBeNull();
    const sent = getMockWebSockets()[0]!.parsedSent<{ type: string; sidechat_id?: string }>();
    expect(sent.find(message => message.type === 'sidechat:create')?.sidechat_id).toBe(id);
    expect(within(tab).getByTestId('sidechat-from')).toHaveTextContent('Side chatfromSide host');

    // The record arrives: the conversation shows; the tab title says where from.
    deliverSideChats([sideChatRecord(id, 'side-host')]);
    await screen.findByTestId(`sidechat-panel-${id}`);
    expect(screen.getByTestId(`preview-tab-sidechat:${id}`)).toHaveTextContent('Side chat · Chat1');

    // The parent's menu lists it to reopen.
    fireEvent.click(within(chatPane as HTMLElement).getByTestId('chat-head-title'));
    expect(await screen.findByRole('menuitem', { name: 'Side chats (1)' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // The parent title focuses the parent conversation.
    await user.click(within(tab).getByTestId('sidechat-open-parent'));
    await waitFor(() => expect(document.querySelector('.pane.focused')).toBe(chatPane));

    // Deleted elsewhere (the record goes): its tab closes.
    deliverSideChats([]);
    await waitFor(() => expect(document.querySelector(`[data-testid="sidechat-tab-${id}"]`)).toBeNull());
    expect(screen.queryByTestId(`preview-tab-sidechat:${id}`)).toBeNull();
  });

  it('Split right (R5-D3) shows what the tab shows in Panel 2 › Preview too, pinned, while another tab comes to the front', async () => {
    world.sessions = [
      session({ id: 'split-a', name: 'Read me', type: 'subtask', task_id: 'task-1' }),
      session({ id: 'split-b', name: 'Answer here', type: 'subtask', task_id: 'task-1' }),
    ];
    // A wide window: at jsdom's 1024 px, opening Panel 2 collapses the
    // left sidebar first (Q24), which this test doesn't exercise.
    const innerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
    onTestFinished(() => { Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth }); });
    const user = userEvent.setup();
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await user.click(await sessionRow('split-a'));
    await expectOpenSession('split-a', 'Read me');
    fireEvent.contextMenu(screen.getByTestId('tab-chat:split-a'));
    await user.click(await screen.findByRole('menuitem', { name: /^Split right/ }));
    const previewTab = await screen.findByTestId('preview-tab-split:chat:split-a');
    expect(previewTab).toHaveTextContent('Read me (Split)');
    expect(previewTab).not.toHaveAttribute('data-ephemeral');
    const duplicate = within(screen.getByTestId('panel2-preview')).getByTestId('preview-split');
    expect(duplicate).toBeInTheDocument();
    // Another conversation in front; the split stays.
    expect(openTabs()).toEqual(['chat:split-a']);
    await user.click(await sessionRow('split-b'));
    await expectOpenSession('split-b', 'Answer here');
    expect(openTabs()).toEqual(['chat:split-a', 'chat:split-b']);
    expect(screen.getByTestId('preview-tab-split:chat:split-a')).toBeInTheDocument();
    // It is followed like what is in front in the window: the Host sends what happens in it.
    const followed = () => getMockWebSockets()[0]!.parsedSent<{ type: string; session_ids?: string[] }>().filter(frame => frame.type === 'events:subscribe_set').at(-1)?.session_ids;
    await waitFor(() => expect(followed()).toEqual(['split-a']));
    // Started again: it is there, with its words.
    await waitFor(() => expect(JSON.parse(localStorage.getItem('gian.ide.layout.v1')!).right?.view).toBe('preview'));
    cleanup();
    resetMockWebSockets();
    __resetPreviewForTests({ keepStorage: true });
    requests.length = 0;
    await boot(installNavigation(null));
    await deliverSync();
    expect(await screen.findByTestId('preview-tab-split:chat:split-a')).toHaveTextContent('Read me (Split)');
    expect(within(screen.getByTestId('panel2-preview')).getByTestId('preview-split')).toBeInTheDocument();
    await waitFor(() => expect(requests.some(request => request.url.includes('/split-a/') && request.url.includes('events'))).toBe(true));
    // Deleted: its tabs close, here too.
    world.sessions = world.sessions.filter(one => one.id !== 'split-a');
    await deliverSync();
    await waitFor(() => expect(screen.queryByTestId('preview-tab-split:chat:split-a')).toBeNull());
    expect(openTabs()).toEqual(['chat:split-b']);
  });

  it('a Session title ▾ offers Schedule… (Q9): gated on today\'s Host, a fixed-target sheet with a create-capable adapter', async () => {
    const adapter = await import('../src/automations8/automations-adapter.js');
    world.sessions = [session({ id: 'sched', name: 'Refactor cart', type: 'subtask', task_id: 'task-1' })];
    const store = { schedules: [] as Schedule[] };
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      await user.click(await sessionRow('sched'));
      await expectOpenSession('sched', 'Refactor cart');
      const openMenu = async () => {
        const title = await waitFor(() => {
          const node = document.querySelector<HTMLElement>('.pane.focused [data-testid="chat-head-title"]');
          expect(node).not.toBeNull();
          return node!;
        });
        fireEvent.click(title);
        return screen.findByRole('menuitem', { name: /Schedule…/ });
      };
      // When create is gated: the item is there, disabled, with the reason.
      adapter.configureAutomationsApi(adapter.createMockAutomationsApi(store, { capabilities: { create: false, delete: false } }));
      const gated = await openMenu();
      expect(gated).toBeDisabled();
      expect(gated).toHaveAttribute('data-tip', expect.stringContaining('needs a newer Gian Host'));
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

      adapter.configureAutomationsApi(adapter.createMockAutomationsApi(store));
      await user.click(await openMenu());
      const sheet = await screen.findByTestId('auto8-new');
      expect(sheet).toHaveTextContent('Schedule Refactor cart');
      expect(within(sheet).getByTestId('auto8-new-fixed')).toHaveTextContent('Refactor cart');
      expect(within(sheet).queryByTestId('auto8-new-target-bot')).toBeNull();
      await user.type(within(sheet).getByTestId('auto8-new-name'), 'Nightly check');
      await user.type(within(sheet).getByTestId('auto8-new-prompt'), 'Run the checks.');
      await user.click(within(sheet).getByTestId('auto8-new-save'));
      await waitFor(() => expect(screen.queryByTestId('schedule-session-layer')).toBeNull());
      expect(store.schedules).toEqual([expect.objectContaining({ name: 'Nightly check', control_session_id: 'sched' })]);
    } finally {
      adapter.configureAutomationsApi(null);
    }
  });

  it('Settings (v0.8.2 flat sidebar) lists Connectors and opens the MCP management there', async () => {
    const user = userEvent.setup();
    const navigation = installNavigation(null);
    await boot(navigation);
    await deliverSync();
    await openSection(user, 'settings');
    const nav = await screen.findByTestId('settings8-nav');
    expect([...nav.querySelectorAll('.side-sec .side-row')].map(node => node.textContent)).toEqual([
      'General', 'Appearance', 'Notifications', 'Shortcuts',
      'Chat', 'Translation',
      'Agents', 'Automations', 'Connectors',
      'Files & Git', 'Browser', 'Terminal', 'Open With',
      'Archive', 'Updates & About',
    ]);
    const mcp = screen.getByTestId('settings8-nav-connectors');
    await user.click(mcp);
    await waitFor(() => expect(mcp).toHaveAttribute('aria-current', 'page'));
    // The 0.8 registry (M7, mock 6). The legacy agent customizations view
    // was removed in v0.8.2 (WS-1b): no link out of the registry.
    // v0.8.2 WS-3c (audit S-17): sentence-case group labels without middots.
    await waitFor(() => expect(screen.getByTestId('conn8-group-builtin')).toHaveTextContent(/^Built-in/));
    expect(screen.getByTestId('conn8-detail')).toHaveTextContent('Gian Built-in MCP');
    expect(screen.queryByTestId('conn8-open-customizations')).toBeNull();
    expect(screen.queryByTestId('open-connectors')).toBeNull();
    await user.click(screen.getByTestId('settings-back'));
    expect(screen.queryByTestId('sidebar-more')).toBeNull();
  });

  it('scrolls Font size only after a delayed anchor is on the visible Settings page', async () => {
    let blockFont = true;
    const realGetElementById = document.getElementById.bind(document);
    const concealed: boolean[] = [];
    vi.spyOn(document, 'getElementById').mockImplementation((id: string) => {
      if (blockFont && id === 'settings-control-chat.fontSize') return null;
      return realGetElementById(id);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scroll(this: HTMLElement) {
      if (this.id !== 'settings-control-chat.fontSize') return;
      concealed.push(this.closest('[data-testid="settings-page"]') === null);
    });
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      await openSection(user, 'agents');
      await waitFor(() => expect(attr('data-mode')).toBe('agents'));
      await user.click(screen.getByTestId('topbar-search'));
      const palette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(palette, 'font size');
      await user.click(await screen.findByRole('option', { name: /^Font size/ }));
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)); });
      expect(concealed).toEqual([]);
      blockFont = false;
      await waitFor(() => expect(concealed.length).toBeGreaterThan(0), { timeout: 3000 });
      expect(concealed.every(hidden => hidden === false)).toBe(true);
      expect(realGetElementById('settings-control-chat.fontSize')).not.toBeNull();
      expect(settingsPage()).not.toBeNull();
    } finally {
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('cancels a pending Font size scroll when Archive replaces that navigation', async () => {
    let blockFont = true;
    const realGetElementById = document.getElementById.bind(document);
    const fontScrolls: string[] = [];
    vi.spyOn(document, 'getElementById').mockImplementation((id: string) => {
      if (blockFont && id === 'settings-control-chat.fontSize') return null;
      return realGetElementById(id);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scroll(this: HTMLElement) {
      if (this.id === 'settings-control-chat.fontSize') fontScrolls.push(this.id);
    });
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      await openSection(user, 'agents');
      await waitFor(() => expect(attr('data-mode')).toBe('agents'));
      await user.click(screen.getByTestId('topbar-search'));
      const fontPalette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(fontPalette, 'font size');
      await user.click(await screen.findByRole('option', { name: /^Font size/ }));
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      await user.click(screen.getByTestId('topbar-search'));
      const archivePalette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(archivePalette, 'Archive');
      await user.click(await screen.findByText('Archive', { selector: '.pal-row-label' }));
      await waitFor(() => {
        expect(screen.getByTestId('settings8-archive')).toBeInTheDocument();
      });
      // Archive is its own Settings item in v0.8.2 (was General › Archive).
      expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'archive');
      blockFont = false;
      await user.click(settingsNavItem('Chat'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
      expect(fontScrolls).toEqual([]);
      expect(realGetElementById('settings-control-chat.fontSize')).not.toBeNull();
    } finally {
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('does not scroll Font size after leaving the arrived page and coming back', async () => {
    let blockFont = true;
    const realGetElementById = document.getElementById.bind(document);
    const fontScrolls: string[] = [];
    vi.spyOn(document, 'getElementById').mockImplementation((id: string) => {
      if (blockFont && id === 'settings-control-chat.fontSize') return null;
      return realGetElementById(id);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scroll(this: HTMLElement) {
      if (this.id === 'settings-control-chat.fontSize') fontScrolls.push(this.id);
    });
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      await openSection(user, 'agents');
      await waitFor(() => expect(attr('data-mode')).toBe('agents'));
      await user.click(screen.getByTestId('topbar-search'));
      const palette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(palette, 'font size');
      await user.click(await screen.findByRole('option', { name: /^Font size/ }));
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); });
      expect(fontScrolls).toEqual([]);
      await openSection(user, 'agents');
      await waitFor(() => expect(attr('data-mode')).toBe('agents'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); });
      blockFont = false;
      await user.click(settingsNavItem('Chat'));
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
      expect(fontScrolls).toEqual([]);
      expect(realGetElementById('settings-control-chat.fontSize')).not.toBeNull();
      expect(settingsPage()).not.toBeNull();
    } finally {
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('does not let a Font size scroll survive picking another Settings page', async () => {
    let blockFont = true;
    const realGetElementById = document.getElementById.bind(document);
    const fontScrolls: string[] = [];
    const livePolls = new Set<number>();
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    vi.spyOn(document, 'getElementById').mockImplementation((id: string) => {
      if (blockFont && id === 'settings-control-chat.fontSize') return null;
      return realGetElementById(id);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scroll(this: HTMLElement) {
      if (this.id !== 'settings-control-chat.fontSize') return;
      fontScrolls.push(this.closest('[data-testid="settings-page"]') === null ? 'hidden' : 'visible');
    });
    vi.spyOn(window, 'setTimeout').mockImplementation((handler, timeout, ...args) => {
      const id = realSetTimeout(() => {
        livePolls.delete(id as number);
        if (typeof handler === 'function') handler(...args);
      }, timeout as number) as unknown as number;
      if (timeout === 50) livePolls.add(id);
      return id;
    });
    vi.spyOn(window, 'clearTimeout').mockImplementation(id => {
      livePolls.delete(id as number);
      realClearTimeout(id as number);
    });
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();
      window.gianDesktop = {
        ...window.gianDesktop!,
        browser: {
          createTab: async () => null,
        } as NonNullable<NonNullable<Window['gianDesktop']>['browser']>,
      };

      await user.click(screen.getByTestId('topbar-search'));
      const palette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(palette, 'font size');
      await user.click(await screen.findByRole('option', { name: /^Font size/ }));
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(livePolls.size).toBeGreaterThan(0);
      expect(fontScrolls).toEqual([]);

      await user.click(settingsNavItem('General'));
      expect(attr('data-mode')).toBe('settings');
      expect(livePolls.size).toBe(0);
      blockFont = false;
      await user.click(settingsNavItem('Chat'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); });
      expect(fontScrolls).toEqual([]);
      expect(livePolls.size).toBe(0);
      expect(realGetElementById('settings-control-chat.fontSize')).not.toBeNull();
      expect(settingsPage()).not.toBeNull();

      await user.click(screen.getByTestId('topbar-search'));
      const again = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(again, 'font size');
      await user.click(await screen.findByRole('option', { name: /^Font size/ }));
      await waitFor(() => expect(fontScrolls).toEqual(['visible']));
      expect(livePolls.size).toBe(0);
    } finally {
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('cancels a Font size scroll when the page is left and re-entered before the poll', async () => {
    let blockFont = true;
    let holdPolls = true;
    const realGetElementById = document.getElementById.bind(document);
    const fontScrolls: string[] = [];
    const held: Array<{ id: number; cleared: boolean; run: () => void }> = [];
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    vi.spyOn(document, 'getElementById').mockImplementation((id: string) => {
      if (blockFont && id === 'settings-control-chat.fontSize') return null;
      return realGetElementById(id);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scroll(this: HTMLElement) {
      if (this.id !== 'settings-control-chat.fontSize') return;
      fontScrolls.push(this.closest('[data-testid="settings-page"]') === null ? 'hidden' : 'visible');
    });
    vi.spyOn(window, 'setTimeout').mockImplementation((handler, timeout, ...args) => {
      if (holdPolls && timeout === 50 && typeof handler === 'function') {
        const id = realSetTimeout(() => {}, 60_000) as unknown as number;
        held.push({ id, cleared: false, run: () => { handler(...args); } });
        return id;
      }
      return realSetTimeout(handler as TimerHandler, timeout as number, ...args);
    });
    vi.spyOn(window, 'clearTimeout').mockImplementation(id => {
      const entry = held.find(item => item.id === (id as number));
      if (entry) entry.cleared = true;
      realClearTimeout(id as number);
    });
    try {
      const user = userEvent.setup();
      const navigation = installNavigation(null);
      await boot(navigation);
      await deliverSync();

      await user.click(screen.getByTestId('topbar-search'));
      const palette = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(palette, 'font size');
      await user.click(await screen.findByRole('option', { name: /^Font size/ }));
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(held.length).toBeGreaterThan(0);
      expect(held.every(entry => entry.cleared)).toBe(false);
      expect(fontScrolls).toEqual([]);

      await openSection(user, 'agents');
      await waitFor(() => expect(attr('data-mode')).toBe('agents'));
      expect(held.every(entry => entry.cleared)).toBe(true);
      expect(livePollCount(held)).toBe(0);
      await user.click(settingsNavItem('Chat'));
      await waitFor(() => expect(attr('data-mode')).toBe('settings'));
      blockFont = false;
      expect(settingsPage()).not.toBeNull();
      for (const entry of held) entry.run();
      await act(async () => { await Promise.resolve(); });
      expect(fontScrolls).toEqual([]);
      expect(held.every(entry => entry.cleared)).toBe(true);

      holdPolls = false;
      await user.click(screen.getByTestId('topbar-search'));
      const again = await screen.findByPlaceholderText('Search sessions, messages, settings, commands…');
      await user.type(again, 'font size');
      await user.click(await screen.findByRole('option', { name: /^Font size/ }));
      await waitFor(() => expect(fontScrolls).toEqual(['visible']));
    } finally {
      cleanup();
      for (const entry of held) realClearTimeout(entry.id);
      vi.restoreAllMocks();
    }
  });
});

function livePollCount(held: Array<{ cleared: boolean }>): number {
  return held.filter(entry => !entry.cleared).length;
}

/** Issue #1: an Inbox approve/reject must reach the Host with the EXACT
 *  native option id of the pending approval (opaque executor ids, never a
 *  guessed one) plus the expected_inbox occurrence fence. An approval whose
 *  canonical record is not synced must never dispatch — the click opens the
 *  canonical card instead. */
function approvalFixture(id: string, sessionId: string): Approval {
  return {
    id,
    session_id: sessionId,
    turn_id: `turn-${id}`,
    turn_number: 2,
    category: 'command',
    title: 'Run the opaque tool',
    command: 'opaque-tool',
    reason: null,
    status: 'pending',
    native_options: [
      { optionId: `opaque-allow-${id}`, label: 'Proceed', kind: 'allow_once' },
      { optionId: `opaque-deny-${id}`, label: 'Stop', kind: 'reject_once' },
    ],
    resolved_by: null,
    resolved_at: null,
    created_at: '2026-10-12T01:00:00.000Z',
  };
}

function approvalInboxItem(
  itemId: string,
  approvalId: string,
  sessionId: string,
  generation: number,
  title: string,
): InboxItemPublic {
  return makeInboxItem({
    id: itemId,
    source_kind: 'session.approval',
    generation,
    title,
    target: { type: 'session', session_id: sessionId, turn: 2, interaction_id: approvalId },
    display: { kind: 'session.approval', interaction_id: approvalId, category: 'command' },
    actions: ['open', 'approve', 'reject'],
  });
}

function deliverInboxSync(items: InboxItemPublic[], approvals: Approval[]): void {
  const socket = getMockWebSockets()[0]!;
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = world.sessions;
  sync.tasks = world.tasks;
  sync.approvals = approvals;
  sync.inbox = {
    inbox_revision: 10,
    pending_count: items.length,
    items,
    truncated: false,
  };
  for (const item of items) inboxRows.set(item.id, item);
  act(() => {
    socket.fakeOpen();
    socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' });
    socket.fakeMessage(sync);
  });
}

interface ResolveFrame {
  type: string;
  session_id?: string;
  approval_id?: string;
  decision?: string;
  native_option_id?: string;
  expected_inbox?: { id: string; generation: number };
}

function resolveFrames(): ResolveFrame[] {
  return getMockWebSockets()[0]!
    .parsedSent<ResolveFrame>()
    .filter(frame => frame.type === 'approval:resolve');
}
