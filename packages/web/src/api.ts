import type {
  AgentImpactResult,
  AgentInstallResult,
  AgentProxyDefaults,
  AgentProxyUpdateCheck,
  EventEnvelope,
  Executor,
  ProductExecutor,
  HostCapabilitiesResponse,
  HostFeatures,
  ProxyCatalogEntry,
  ProxyCatalogItem,
  ProxyCatalogList,
  ProxyCatalogSourceState,
  ProxyStatusEvent,
  SlackConnectionState,
  Session,
  SystemConfig,
  TerminalOptions,
  UserAgentStatus,
  Workspace,
  ProxyCapabilities,
  RuntimeDiscoverResponse,
  RuntimeProbeRequest,
  RuntimeProbeResponse,
  ManagedRuntimeInstallProgress,
  ManagedRuntimeInstallStreamFrame,
  ManagedRuntimeGeneration,
} from '@gian/shared';
import {
  isSession,
  parseSessionList,
  isInboxItemPublic,
} from '@gian/shared';
import { LOGIN_CHOICE_UNKNOWN } from './agents/login-choice.js';
import type { LoginChoice } from './agents/official-agents.js';
import { agoOf } from './utils/host-time.js';

export type { ProxyStatusEvent, SlackBridgeStatusEvent, SlackConnectionState } from '@gian/shared';

/** How much this page has sent to the Host that isn't answered yet: a small window waits for it before it goes. */
export const sentOnTheWay = (): number => onTheWay;
let onTheWay = 0;
const fetch: typeof globalThis.fetch = (...request) => {
  const answer = globalThis.fetch(...request);
  if ((request[1]?.method ?? 'GET') === 'GET') return answer;
  onTheWay += 1;
  const over = () => { onTheWay -= 1; };
  void Promise.resolve(answer).then(over, over);
  return answer;
};

export interface TreeEntry {
  name: string;
  type: 'dir' | 'file';
  path: string;
}

export async function loadLinkPreviewResponse(url: string, signal?: AbortSignal): Promise<Response> {
  return fetch(`/api/link-preview?url=${encodeURIComponent(url)}`, { signal });
}

export function makeWsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws`;
}

export async function loadWorkspaces(): Promise<Workspace[]> {
  const res = await fetch('/api/workspaces');
  return (await res.json()) as Workspace[];
}

export async function loadSessions(): Promise<Session[]> {
  const res = await fetch('/api/sessions');
  if (!res.ok) throw new Error(`Session list load failed (${res.status})`);
  return parseSessionList(await res.json());
}

export async function loadArchivedSessions(): Promise<Session[]> {
  const res = await fetch('/api/sessions?archived=true');
  if (!res.ok) throw new Error(`Archived sessions load failed (${res.status})`);
  return parseSessionList(await res.json());
}

export async function loadSession(id: string): Promise<Session | null> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Session load failed (${res.status})`);
  const body: unknown = await res.json();
  if (!isSession(body)) throw new Error('Invalid session response');
  return body;
}

export async function rebindDeletedSessionAgent(
  sessionId: string,
  agentId: string,
): Promise<Session> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/rebind-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent_id: agentId }),
  });
  // The Go Host answers with the session itself, the older one with `{ session }`.
  const body = await response.json() as Partial<Session> & { session?: Session; error?: string };
  const session = body.session ?? body;
  if (!response.ok || !isSession(session)) {
    throw new Error(body.error ?? `Session Agent repair failed (${response.status})`);
  }
  return session;
}

// NOTE: the REST archive/delete session helpers were removed in Phase 3a of
// the UI Operation Layer — all archive/delete entry points (including the git
// pane's session delete, Phase 3b) dispatch the WS-backed session.archive /
// session.delete operations.

export interface EventHistoryPage {
  events: EventEnvelope[];
  nextCursor: number | null;
  hasMore: boolean;
}

export type EventHistoryLoadErrorKind = 'http' | 'network' | 'invalid-response';

/** A history request must never be indistinguishable from a genuinely empty
 * page. Callers use this structured error to retain live transcript state and
 * offer the right retry path. */
export class EventHistoryLoadError extends Error {
  readonly kind: EventHistoryLoadErrorKind;
  readonly status: number | null;
  readonly originalError?: unknown;

  constructor(
    kind: EventHistoryLoadErrorKind,
    message: string,
    options: { status?: number; originalError?: unknown } = {},
  ) {
    super(message);
    this.name = 'EventHistoryLoadError';
    this.kind = kind;
    this.status = options.status ?? null;
    this.originalError = options.originalError;
  }
}

export async function loadEvents(sessionId: string, beforeTurn?: number | null): Promise<EventHistoryPage> {
  const query = beforeTurn == null ? '' : `?before=${encodeURIComponent(beforeTurn)}`;
  let res: Response;
  try {
    res = await fetch(`/api/sessions/${sessionId}/events${query}`);
  } catch (error) {
    throw new EventHistoryLoadError('network', 'Unable to reach the event history endpoint.', {
      originalError: error,
    });
  }
  if (!res.ok) {
    throw new EventHistoryLoadError('http', `Event history request failed with HTTP ${res.status}.`, {
      status: res.status,
    });
  }
  let body: EventHistoryPage | EventEnvelope[];
  try {
    body = (await res.json()) as EventHistoryPage | EventEnvelope[];
  } catch (error) {
    throw new EventHistoryLoadError('invalid-response', 'Event history response was not valid JSON.', {
      status: res.status,
      originalError: error,
    });
  }
  // Development fixtures and an older Host may still return the pre-pagination
  // array. Treat it as one complete page during rolling upgrades.
  if (Array.isArray(body)) return { events: body, nextCursor: null, hasMore: false };
  if (!body || !Array.isArray(body.events) || typeof body.hasMore !== 'boolean'
    || (body.nextCursor !== null && typeof body.nextCursor !== 'number')) {
    throw new EventHistoryLoadError('invalid-response', 'Event history response had an invalid shape.', {
      status: res.status,
    });
  }
  return body;
}

export interface WorkingTree {
  /** `ws:<workspace_id>` for workspace primary, `wt:<session_id>` for linked. */
  id: string;
  kind: 'workspace' | 'worktree';
  /** Display label without branch suffix (the UI appends `(branch)`). */
  label: string;
  path: string;
  branch: string | null;
  workspace_id: string;
  workspace_name: string;
  session_id: string | null;
  session_name: string | null;
}

export async function loadWorkingTrees(options: { refresh?: boolean } = {}): Promise<WorkingTree[]> {
  const res = await fetch(`/api/working_trees${options.refresh ? '?refresh=1' : ''}`);
  // Keep transport failure distinct from a legitimate empty list. Callers can
  // then retain the last known-good picker contents instead of flashing empty.
  if (!res.ok) throw new Error(`working trees request failed (${res.status})`);
  return (await res.json()) as WorkingTree[];
}

export async function loadTree(workingTreeId: string, path: string): Promise<TreeEntry[]> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/tree?path=${encodeURIComponent(path)}`);
  if (!res.ok) return [];
  return (await res.json()) as TreeEntry[];
}

export async function loadFile(workingTreeId: string, path: string): Promise<{ content: string; size: number } | null> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/file?path=${encodeURIComponent(path)}`);
  if (!res.ok) return null;
  return (await res.json()) as { content: string; size: number };
}

/** Preview a clicked absolute path that is not inside a registered working tree. */
export async function loadAbsoluteFile(path: string): Promise<{ content: string; size: number } | null> {
  const res = await fetch(`/api/files/content?path=${encodeURIComponent(path)}`);
  if (!res.ok) return null;
  return (await res.json()) as { content: string; size: number };
}

/** A row of the Host's own filesystem (docs/desktop-local-files.md). */
export interface LocalEntry {
  name: string;
  /** Absolute. */
  path: string;
  /** A package (an app, a document that is a folder) is one entry. */
  kind: 'folder' | 'file' | 'link' | 'package';
  hidden: boolean;
  modTime: string;
  linkTarget: string | null;
  /** What a link leads to, where the Host may look: null when it can't say. */
  linkIsDir: boolean | null;
  /** How well a search match fits, best is 0 (left out then). */
  rank?: number;
}

export interface LocalListing {
  path: string;
  entries: LocalEntry[];
  /** Asks for the next page; '' at the end. */
  nextCursor: string;
}

export interface LocalSearchResult {
  matches: LocalEntry[];
  /** What stopped the search early: results, entries, depth, time. */
  limits: string[];
  skipped: Array<{ path: string; reason: string }>;
}

/** `code` is the Host's, or `unavailable`: this Host has no such route. */
export class LocalFilesError extends Error {
  constructor(readonly code: string) {
    super(`Local files: ${code}`);
    this.name = 'LocalFilesError';
  }
}

/** This Host or this window has no access to local folders at all: an older
 *  Host, or a browser instead of the desktop app. */
export const noLocalFiles = (error: unknown): boolean => error instanceof LocalFilesError
  && ['unavailable', 'desktop_client_required', 'desktop_origin_required', 'unauthorized'].includes(error.code);

async function readLocalFiles<T>(route: string, query: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/local-fs/${route}?${new URLSearchParams(query)}`, signal ? { signal } : {});
  // An older Host answers with the app's page or a 404 of its own.
  const body = await res.json().catch(() => null) as (T & { error?: string }) | null;
  signal?.throwIfAborted();
  if (!res.ok || !body) throw new LocalFilesError(typeof body?.error === 'string' && body.error !== 'Not Found' ? body.error : 'unavailable');
  return body;
}

export const loadLocalRoots = () => readLocalFiles<{ roots: Array<{ name: string; path: string }> }>('roots', {});

export const loadLocalFolder = (path: string, { hidden = false, cursor = '', signal }: { hidden?: boolean; cursor?: string; signal?: AbortSignal } = {}) =>
  readLocalFiles<LocalListing>('list', { path, includeHidden: String(hidden), limit: '500', cursor }, signal);

export function searchLocalFiles(root: string, query: string, { hidden = false, ignored = false, signal }: { hidden?: boolean; ignored?: boolean; signal?: AbortSignal } = {}) {
  const [q, nfd] = [query.normalize('NFC'), query.normalize('NFD')];
  return readLocalFiles<LocalSearchResult>('search', {
    root, q, ...(nfd === q ? {} : { nfd }), includeHidden: String(hidden), includeIgnored: String(ignored), limit: '200',
  }, signal);
}

export interface ChangedEntry {
  path: string;
  kind: 'create' | 'update' | 'delete' | 'rename';
  staged: boolean;
  added: number;
  removed: number;
  /** Last-turn only: absolute root the change was produced under when it is
   *  not the viewed tree (the turn ran in another worktree). `path` is
   *  relative to this root; absent for in-tree entries. */
  root?: string;
  /** Last-turn only: true when the file lives outside the viewed tree. Its
   *  patch comes from the persisted turn snapshot, never from viewed-tree
   *  git or the filesystem. */
  external?: boolean;
}

/** Diff comparison scope. Mirrors Codex's picker plus the legacy `all`:
 *   - `all`      = working tree vs HEAD (staged+unstaged, the historical
 *                  default; default-omitted from the URL so it stays
 *                  byte-identical to the pre-scope endpoint — older
 *                  callers rely on that). Shown in the picker as "Uncommitted".
 *   - `unstaged` = working tree vs index.
 *   - `staged`   = index vs HEAD.
 *   - `commit`   = a single commit's delta (HEAD's by default; `sha` pins
 *                  any commit — the Committed submenu).
 *   - `branch`   = the whole branch vs its base (merge-base) + untracked.
 *   - `lastturn` = persisted files and patches from one exact agent turn;
 *                  Git fills provider-omitted details when available. */
export type ChangeScope = 'all' | 'unstaged' | 'staged' | 'commit' | 'branch' | 'lastturn';

/** A commit on the current branch since it diverged from the remote default. */
export interface BranchCommit {
  sha: string;
  subject: string;
  /** git's relative date (`%cr`), e.g. "19 hours ago". */
  rel: string;
}

/** Branch picker data for the Changes inspector's second row: the checked-out
 *  head, the detected remote-default compare base, and every local + remote
 *  branch. */
export interface BranchList {
  head: string;
  /** Detected remote-default compare base (with local/session fallback), or
   *  null when none could be determined. */
  base: string | null;
  branches: string[];
}

// Git History read model. Kept worktree-scoped and distinct from the Changes
// rail's BranchCommit/ChangedEntry state even though both surfaces reuse the
// same diff renderer.
export interface GitHistoryRef {
  name: string;
  shortName: string;
  kind: 'local' | 'remote' | 'tag';
  target: string;
}

export interface GitHistoryAuthor {
  name: string;
  email: string;
}

export interface GitHistoryCommit {
  sha: string;
  parents: string[];
  author: GitHistoryAuthor;
  authoredAt: string;
  committedAt: string;
  subject: string;
  bodyPreview: string;
  refs: GitHistoryRef[];
  isMerge: boolean;
  isRoot: boolean;
}

export interface GitHistoryPage {
  items: GitHistoryCommit[];
  nextCursor: string | null;
  snapshot: string | null;
  currentRef: string | null;
  /** Actual HEAD commit, independent of the selected ref/filter snapshot. */
  headSha: string | null;
  selectedRef: string;
  availableRefs: GitHistoryRef[];
  /** Returned on the first page; later pages intentionally return []. */
  availableAuthors: GitHistoryAuthor[];
}

export interface GitHistoryChangedFile {
  path: string;
  oldPath?: string;
  status: 'added' | 'copied' | 'deleted' | 'modified' | 'renamed' | 'type-changed' | 'unknown';
  added: number;
  removed: number;
  binary: boolean;
}

export interface GitHistoryCommitDetail extends GitHistoryCommit {
  body: string;
  base: string;
  files: GitHistoryChangedFile[];
}

export interface GitHistoryFileDiff {
  sha: string;
  base: string;
  path: string;
  diff: string;
  truncated: boolean;
}

export interface GitHistoryReachability {
  sha: string;
  reachable: boolean;
}

export interface GitHistoryFetchResult {
  ok: true;
  fetchedAt?: string;
  /** Not every Host says it: then the history itself is compared. */
  refsChanged?: boolean;
  coalesced?: boolean;
}

export class GitHistoryRequestError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly unknownOutcome: boolean;
  readonly refsChanged: boolean;
  readonly status: number;

  constructor(input: {
    code: string;
    message: string;
    retryable?: boolean;
    unknownOutcome?: boolean;
    refsChanged?: boolean;
    status: number;
  }) {
    super(input.message);
    this.name = 'GitHistoryRequestError';
    this.code = input.code;
    this.retryable = input.retryable ?? false;
    this.unknownOutcome = input.unknownOutcome ?? false;
    this.refsChanged = input.refsChanged ?? false;
    this.status = input.status;
  }
}

async function gitHistoryResponse<T>(response: Response): Promise<T> {
  const raw = await response.json().catch(() => null) as {
    error?: {
      code?: string;
      message?: string;
      retryable?: boolean;
      unknownOutcome?: boolean;
      refsChanged?: boolean;
    };
  } | null;
  if (!response.ok) {
    throw new GitHistoryRequestError({
      code: raw?.error?.code ?? 'git_history_request_failed',
      message: raw?.error?.message ?? `Git History request failed (${response.status})`,
      retryable: raw?.error?.retryable,
      unknownOutcome: raw?.error?.unknownOutcome,
      refsChanged: raw?.error?.refsChanged,
      status: response.status,
    });
  }
  return raw as T;
}

export async function loadGitHistory(
  workingTreeId: string,
  options: {
    limit?: number;
    cursor?: string | null;
    q?: string;
    ref?: string | null;
    author?: string | null;
  } = {},
): Promise<GitHistoryPage> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.cursor) params.set('cursor', options.cursor);
  if (options.q) params.set('q', options.q);
  if (options.ref) params.set('ref', options.ref);
  if (options.author) params.set('author', options.author);
  const query = params.size ? `?${params.toString()}` : '';
  const response = await fetch(
    `/api/working_trees/${encodeURIComponent(workingTreeId)}/history${query}`,
  );
  return gitHistoryResponse<GitHistoryPage>(response);
}

export async function loadGitHistoryCommit(
  workingTreeId: string,
  sha: string,
): Promise<GitHistoryCommitDetail> {
  const response = await fetch(
    `/api/working_trees/${encodeURIComponent(workingTreeId)}/history/${encodeURIComponent(sha)}`,
  );
  return gitHistoryResponse<GitHistoryCommitDetail>(response);
}

export async function loadGitHistoryCommitReachability(
  workingTreeId: string,
  sha: string,
): Promise<GitHistoryReachability> {
  const response = await fetch(
    `/api/working_trees/${encodeURIComponent(workingTreeId)}/history/${encodeURIComponent(sha)}/reachability`,
  );
  return gitHistoryResponse<GitHistoryReachability>(response);
}

export async function loadGitHistoryFileDiff(
  workingTreeId: string,
  sha: string,
  path: string,
): Promise<GitHistoryFileDiff> {
  const params = new URLSearchParams({ path });
  const response = await fetch(
    `/api/working_trees/${encodeURIComponent(workingTreeId)}/history/${encodeURIComponent(sha)}/diff?${params.toString()}`,
  );
  return gitHistoryResponse<GitHistoryFileDiff>(response);
}

/** Mutation transport for the registered History Fetch operation only. */
export async function fetchGitHistory(workingTreeId: string): Promise<GitHistoryFetchResult> {
  const response = await fetch(
    `/api/working_trees/${encodeURIComponent(workingTreeId)}/fetch`,
    { method: 'POST' },
  );
  return gitHistoryResponse<GitHistoryFetchResult>(response);
}

export async function loadChanged(
  workingTreeId: string,
  scope: ChangeScope = 'all',
  sha?: string | null,
  base?: string | null,
  sessionId?: string | null,
  turn?: number | null,
): Promise<ChangedEntry[]> {
  const params = new URLSearchParams();
  if (scope !== 'all') params.set('scope', scope);
  if (scope === 'commit' && sha) params.set('sha', sha);
  if (scope === 'branch' && base) params.set('base', base);
  // `ws:`/`ext:` trees don't carry a session server-side; the host validates
  // the id against the tree's workspace before trusting it.
  if (scope === 'lastturn' && sessionId) params.set('session', sessionId);
  if (scope === 'lastturn' && turn != null) params.set('turn', String(turn));
  const q = params.size ? `?${params.toString()}` : '';
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/changed${q}`);
  // Throws on failure: the changes-diff store's list status must distinguish
  // a failed load (error state + retry) from a scope with no changes.
  if (!res.ok) throw new Error(`Changed-files load failed (${res.status})`);
  return (await res.json()) as ChangedEntry[];
}

/** Commits on the branch since divergence — the Changes picker's Committed row. */
export async function loadCommits(workingTreeId: string): Promise<BranchCommit[]> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/commits`);
  if (!res.ok) return [];
  // The Go Host sends the date itself.
  const commits = (await res.json()) as Array<Omit<BranchCommit, 'rel'> & { rel?: string; authored_at?: string }>;
  return commits.map(({ sha, subject, rel, authored_at }) => ({ sha, subject, rel: rel ?? agoOf(authored_at) }));
}

/** Branches for the Branch scope's compare-base picker (second row). Named
 *  distinct from the workspace-scoped `loadBranches` below. */
export async function loadBranchList(workingTreeId: string): Promise<BranchList | null> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/branches`);
  if (!res.ok) return null;
  return (await res.json()) as BranchList;
}

/** Stage a single file (`git add -- <path>`). Index-only — never touches file
 *  contents. Returns true on success. */
export async function stageFile(workingTreeId: string, path: string): Promise<boolean> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/stage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  return res.ok;
}

/** Unstage a single file (`git reset HEAD -- <path>`). Index-only. */
export async function unstageFile(workingTreeId: string, path: string): Promise<boolean> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/unstage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  return res.ok;
}

export async function loadProxyModels(
  executor: 'claude' | 'codex',
  agentId?: string | null,
): Promise<Array<import('@gian/shared').CcModelCapabilities | import('@gian/shared').CodexModelCapabilities>> {
  const query = agentId ? `?agent=${encodeURIComponent(agentId)}` : '';
  const res = await fetch(`/api/proxy/${executor}/models${query}`);
  if (!res.ok) return [];
  const body = (await res.json()) as { models: Array<import('@gian/shared').CcModelCapabilities | import('@gian/shared').CodexModelCapabilities> };
  return body.models ?? [];
}

export async function loadProxyCapabilities(
  executor: Executor,
  agentId?: string | null,
): Promise<ProxyCapabilities> {
  const query = agentId ? `?agent=${encodeURIComponent(agentId)}` : '';
  const response = await fetch(`/api/proxy/${executor}/capabilities${query}`);
  return agentResponse<ProxyCapabilities>(response);
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return agentResponse<T>(response);
}

/** Query helper for `catalog.resolve`. POST only because the config maps
 *  do not fit a GET query string; the call does not persist Host state. */
export async function loadResolvedProxyCatalog(
  executor: Executor,
  params: {
    catalogRevision: string;
    sessionConfig: Record<string, import('@gian/shared').ConfigValue>;
    turnConfig: Record<string, import('@gian/shared').ConfigValue>;
    sessionId?: string;
  },
  agentId?: string | null,
): Promise<import('@gian/shared').ResolvedProxyCatalog> {
  const query = agentId ? `?agent=${encodeURIComponent(agentId)}` : '';
  return postJson(`/api/proxy/${executor}/catalog/resolve${query}`, params);
}

/** Agent API failure carrying the Host's machine-readable `code` when one was
 *  returned, so views can map errors to the field that caused them. */
export class AgentApiError extends Error {
  readonly code?: string;
  readonly reason?: string;

  constructor(message: string, code?: string, reason?: string) {
    super(message);
    this.name = 'AgentApiError';
    if (code !== undefined) this.code = code;
    if (reason !== undefined) this.reason = reason;
  }
}

async function agentResponse<T>(response: Response): Promise<T> {
  // A route the Host doesn't have is answered in plain text.
  const body = await response.json().catch(() => null) as (T & { error?: string; code?: string; reason?: unknown }) | null;
  if (!response.ok || !body) {
    throw new AgentApiError(
      body?.error ?? `Agent request failed (${response.status})`,
      body?.code,
      typeof body?.reason === 'string' ? body.reason : undefined,
    );
  }
  return body;
}

const AGENT_CACHE_TTL_MS = 30_000;
let agentCache: { agents: UserAgentStatus[]; expiresAt: number } | null = null;
let agentRequest: Promise<UserAgentStatus[]> | null = null;
let agentRequestRefresh = false;
let agentCacheGeneration = 0;

export function peekAgents(): UserAgentStatus[] | null {
  return agentCache?.agents ?? null;
}

/** Clear the module-level agent list cache so the next `loadAgents()` fetches
 *  fresh data from the Host. */
export function invalidateAgentCache(): void {
  agentCacheGeneration += 1;
  agentCache = null;
}

function cacheAgent(agent: UserAgentStatus): UserAgentStatus {
  agentCacheGeneration += 1;
  if (agentCache) {
    agentCache = {
      agents: [agent, ...agentCache.agents.filter(candidate => candidate.id !== agent.id)],
      expiresAt: Date.now() + AGENT_CACHE_TTL_MS,
    };
  }
  return agent;
}

/** Saved user Agents with their live path/Proxy probe status. Unsaved
 *  catalog kinds are never listed (issue #97). */
export async function loadAgents(options: { refresh?: boolean } = {}): Promise<UserAgentStatus[]> {
  const refresh = options.refresh === true;
  if (!refresh && agentCache && agentCache.expiresAt > Date.now()) return agentCache.agents;
  if (agentRequest && (!refresh || agentRequestRefresh)) return agentRequest;
  if (refresh) agentCacheGeneration += 1;
  const query = refresh ? '?refresh=1' : '';
  const generation = agentCacheGeneration;
  const request = fetch(`/api/agents${query}`)
    .then(response => agentResponse<{ agents: UserAgentStatus[] }>(response))
    .then(body => {
      if (agentCacheGeneration === generation) {
        agentCache = { agents: body.agents, expiresAt: Date.now() + AGENT_CACHE_TTL_MS };
      }
      return body.agents;
    })
    .finally(() => {
      if (agentRequest === request) {
        agentRequest = null;
        agentRequestRefresh = false;
      }
    });
  agentRequest = request;
  agentRequestRefresh = refresh;
  return request;
}

let lastQuota: import('@gian/shared').OfficialQuotaSnapshot | null = null;

/** What `loadOfficialQuota` read last, for a page to start from. */
export function peekOfficialQuota(): import('@gian/shared').OfficialQuotaSnapshot | null {
  return lastQuota;
}

/** Official-account state per Agent (the menu-bar quota snapshot): it is
 *  where the Host reports an Agent CLI that still needs `auth_required`. */
export async function loadOfficialQuota(): Promise<import('@gian/shared').OfficialQuotaSnapshot> {
  const response = await fetch('/api/agents/official-quota');
  return lastQuota = await agentResponse<import('@gian/shared').OfficialQuotaSnapshot>(response);
}

export async function refreshOfficialQuota(agentId: string): Promise<import('@gian/shared').OfficialQuotaSnapshot> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/official-quota/refresh`, { method: 'POST' });
  return lastQuota = await agentResponse<import('@gian/shared').OfficialQuotaSnapshot>(response);
}

/** Full `/api/proxies` body: the legacy static kind list plus the
 *  Host-authoritative Proxy Catalog projection (`catalog.items` drives the
 *  Agents page marketplace surface; `catalog.source` carries the
 *  ready/stale/error/empty sync state). */
export interface ProxyCatalogResponse {
  proxies: ProxyCatalogEntry[];
  catalog: ProxyCatalogList;
}

export async function loadProxyCatalog(): Promise<ProxyCatalogResponse> {
  const response = await fetch('/api/proxies');
  return agentResponse<ProxyCatalogResponse>(response);
}

/** Ask the Host to sync the official Catalog (conditional fetch; the
 *  last-known-good cache survives failures Host-side). Returns the fresh
 *  projection. */
export async function syncProxyCatalog(): Promise<ProxyCatalogList> {
  const response = await fetch('/api/proxies/sync', { method: 'POST' });
  return agentResponse<ProxyCatalogList>(response);
}

export interface CatalogMutationReceipt {
  pluginId: string;
  pluginVersion: string;
  [key: string]: unknown;
}

async function catalogMutation(pluginId: string, action: string): Promise<CatalogMutationReceipt> {
  const response = await fetch(`/api/proxies/${encodeURIComponent(pluginId)}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const body = await agentResponse<{ receipt: CatalogMutationReceipt }>(response);
  invalidateAgentCache();
  return body.receipt;
}

export async function installCatalogProxy(pluginId: string): Promise<CatalogMutationReceipt> {
  return catalogMutation(pluginId, 'install');
}

export async function updateCatalogProxy(pluginId: string): Promise<CatalogMutationReceipt> {
  return catalogMutation(pluginId, 'update');
}

export async function rollbackCatalogProxy(pluginId: string): Promise<CatalogMutationReceipt> {
  return catalogMutation(pluginId, 'rollback');
}

export interface IntegrationUninstallReceipt {
  removedAgents: number;
  removedRuntime: boolean;
  removedProxy: boolean;
}

export interface IntegrationUninstallConflict {
  agentId: string;
  name: string;
  runningSessions: number;
}

/** Sentinel run-error prefix for the 409 in-flight-Session guard on
 *  Integration uninstall; the Agents view renders the localized conflict
 *  notice from the JSON payload in the suffix. */
export const INTEGRATION_UNINSTALL_BLOCKED_PREFIX = 'INTEGRATION_UNINSTALL_BLOCKED:';

/** Uninstall one Integration: bound Agents, managed Runtime generations and
 *  the Proxy package go together. Idempotent — an absent Integration returns
 *  an all-zero receipt. */
export async function uninstallIntegration(pluginId: string): Promise<IntegrationUninstallReceipt> {
  const response = await fetch(`/api/proxies/${encodeURIComponent(pluginId)}/uninstall`, {
    method: 'POST',
  });
  const body = await response.json() as {
    receipt?: IntegrationUninstallReceipt;
    error?: string;
    code?: string;
    conflicts?: IntegrationUninstallConflict[];
  };
  if (!response.ok) {
    if (body.code === 'INTEGRATION_HAS_RUNNING_SESSIONS' && Array.isArray(body.conflicts)) {
      throw new Error(`${INTEGRATION_UNINSTALL_BLOCKED_PREFIX}${JSON.stringify(body.conflicts)}`);
    }
    throw new Error(body.error ?? `Agent request failed (${response.status})`);
  }
  invalidateAgentCache();
  return body.receipt!;
}

/** WP6 Runtime control plane: discover the Runtime one installed Catalog
 *  Proxy's Manifest declares — kind, display name, candidate paths and the
 *  Host-projected setup/available actions. The response is authoritative:
 *  Web renders exactly what the Host returns and never invents actions. */
export async function discoverProxyRuntime(pluginId: string): Promise<RuntimeDiscoverResponse> {
  const response = await fetch(
    `/api/proxies/${encodeURIComponent(pluginId)}/runtime/discover`,
    { method: 'POST' },
  );
  return agentResponse<RuntimeDiscoverResponse>(response);
}

/** Probe one candidate/manual Runtime path. Web submits the raw path only;
 *  canonicalization and safety validation stay Host-side. The response
 *  echoes the selected path, the probed profile, any readinessIssue and the
 *  refreshed available actions. */
export async function probeProxyRuntime(
  pluginId: string,
  path: string,
): Promise<RuntimeProbeResponse> {
  const response = await fetch(
    `/api/proxies/${encodeURIComponent(pluginId)}/runtime/probe`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path } satisfies RuntimeProbeRequest),
    },
  );
  return agentResponse<RuntimeProbeResponse>(response);
}

export async function installManagedRuntime(
  pluginId: string,
  agentId?: string,
  onProgress?: (progress: ManagedRuntimeInstallProgress) => void,
): Promise<ManagedRuntimeGeneration> {
  const response = await fetch(
    `/api/proxies/${encodeURIComponent(pluginId)}/runtime/install`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(onProgress ? { accept: 'application/x-ndjson' } : {}),
      },
      body: JSON.stringify(agentId ? { agentId } : {}),
    },
  );
  if (!response.ok) return agentResponse<{ generation: ManagedRuntimeGeneration }>(response)
    .then(body => body.generation);
  if (onProgress && response.headers.get('content-type')?.includes('application/x-ndjson')) {
    const generation = await readManagedRuntimeInstallStream(response, onProgress);
    invalidateAgentCache();
    return generation;
  }
  const body = await agentResponse<{ generation: ManagedRuntimeGeneration }>(response);
  invalidateAgentCache();
  return body.generation;
}

const RUNTIME_PROGRESS_STAGES = new Set<ManagedRuntimeInstallProgress['stage']>([
  'catalog',
  'proxy',
  'runtime-discovery',
  'runtime-plan',
  'runtime-download',
  'runtime-verify',
  'combination-verify',
  'activation',
]);
const RUNTIME_PROGRESS_STATUSES = new Set<ManagedRuntimeInstallProgress['status']>([
  'started',
  'progress',
  'completed',
]);
const MAX_RUNTIME_PROGRESS_LINE_BYTES = 64 * 1024;
const MAX_RUNTIME_PROGRESS_FRAMES = 20_000;

function parsedRuntimeProgress(value: unknown): ManagedRuntimeInstallProgress | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (!RUNTIME_PROGRESS_STAGES.has(input.stage as ManagedRuntimeInstallProgress['stage'])
    || !RUNTIME_PROGRESS_STATUSES.has(input.status as ManagedRuntimeInstallProgress['status'])) {
    return null;
  }
  for (const key of ['componentId', 'version'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || input[key].length > 256)) return null;
  }
  for (const key of ['receivedBytes', 'totalBytes'] as const) {
    if (input[key] !== undefined
      && (!Number.isSafeInteger(input[key]) || Number(input[key]) < 0)) return null;
  }
  return input as unknown as ManagedRuntimeInstallProgress;
}

async function readManagedRuntimeInstallStream(
  response: Response,
  onProgress: (progress: ManagedRuntimeInstallProgress) => void,
): Promise<ManagedRuntimeGeneration> {
  if (!response.body) throw new Error('Runtime install progress stream is unavailable.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let frames = 0;
  let generation: ManagedRuntimeGeneration | null = null;

  const consume = (line: string): void => {
    if (line === '') return;
    if (new TextEncoder().encode(line).length > MAX_RUNTIME_PROGRESS_LINE_BYTES) {
      throw new Error('Runtime install progress frame is too large.');
    }
    frames += 1;
    if (frames > MAX_RUNTIME_PROGRESS_FRAMES) {
      throw new Error('Runtime install progress stream exceeded its frame limit.');
    }
    let frame: ManagedRuntimeInstallStreamFrame;
    try {
      frame = JSON.parse(line) as ManagedRuntimeInstallStreamFrame;
    } catch {
      throw new Error('Runtime install progress stream returned invalid JSON.');
    }
    if (frame.type === 'progress') {
      const progress = parsedRuntimeProgress(frame.progress);
      if (!progress) throw new Error('Runtime install progress stream returned an invalid event.');
      try { onProgress(progress); } catch { /* presentation callback */ }
      return;
    }
    if (frame.type === 'error') {
      if (!frame.error || typeof frame.error.message !== 'string' || frame.error.message.length > 2048) {
        throw new Error('Runtime install progress stream returned an invalid error.');
      }
      throw new Error(frame.error.message);
    }
    if (frame.type === 'result') {
      if (!frame.generation || typeof frame.generation !== 'object' || generation) {
        throw new Error('Runtime install progress stream returned an invalid result.');
      }
      generation = frame.generation;
      return;
    }
    throw new Error('Runtime install progress stream returned an unknown frame.');
  };

  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    pending += decoder.decode(chunk.value, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      consume(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
    if (new TextEncoder().encode(pending).length > MAX_RUNTIME_PROGRESS_LINE_BYTES) {
      throw new Error('Runtime install progress frame is too large.');
    }
  }
  pending += decoder.decode();
  if (pending !== '') consume(pending);
  if (!generation) throw new Error('Runtime install progress stream ended without a result.');
  return generation;
}

export interface AgentDraftDefaults {
  name: string;
  cliPath: string | null;
  home?: { kind: 'default'; path: string }
    | { kind: 'unavailable'; reason?: { code: string; message: string } }
    | null;
}

/** Prefill for a new draft card: numbered name and the kind's existing path. */
export async function loadAgentDraftDefaults(
  pluginId: string,
): Promise<AgentDraftDefaults> {
  const response = await fetch(`/api/proxies/${encodeURIComponent(pluginId)}/draft-defaults`);
  return agentResponse<AgentDraftDefaults>(response);
}

export interface CreateAgentInput {
  name: string;
  pluginId?: string;
  proxy?: ProductExecutor;
  home?: { kind: 'managed' } | { kind: 'custom'; path: string } | { kind: 'default'; expectedPath: string };
  /** ADR-0102: per-Agent Runtime binding; 'custom' pins a user-provided
   *  Runtime path probed by the Host before the Agent is persisted. */
  runtime?: { kind: 'managed' } | { kind: 'custom'; path: string };
  cliPath?: string | null;
  defaults?: Partial<AgentProxyDefaults>;
}

export async function createAgent(input: CreateAgentInput): Promise<UserAgentStatus> {
  const response = await fetch('/api/agents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await agentResponse<{ agent: UserAgentStatus }>(response);
  return cacheAgent(body.agent);
}

export interface UpdateAgentInput {
  name?: string;
  home?: { kind: 'managed' } | { kind: 'custom'; path: string };
  /** v0.8.2 WS-4a (BE-2): switch between the managed runtime and a custom
   *  executable. The Host stops the Agent's running sessions first. */
  runtime?: { kind: 'managed' } | { kind: 'custom'; path: string };
  cliPath?: string | null;
  proxy?: ProductExecutor;
  defaults?: Partial<AgentProxyDefaults>;
  enabled?: boolean;
}

/** Sentinel run-error prefix for the 409 running-session guard on PATCH
 *  enabled=false (precedent: SCHEDULE_REVISION_CONFLICT_MESSAGE). The Agents
 *  view recognizes it and renders the localized conflict notice with the
 *  count carried in the suffix. */
export const AGENT_DISABLE_BLOCKED_PREFIX = 'AGENT_DISABLE_BLOCKED:';

/** Open the native folder picker for a draft or saved Agent HOME. The Go Host
 *  has one for every folder. */
export async function pickAgentHome(): Promise<string | null> {
  const picked = await pickWorkspaceFolder();
  if (picked.error) throw new AgentApiError(picked.error);
  return picked.path ?? null;
}

/** Open the native file picker for a Custom Agent's Runtime path (ADR-0102).
 *  Picks a file (executable or launch script), unlike the HOME folder picker. */
export async function pickAgentRuntime(): Promise<string | null> {
  const response = await fetch('/api/agents/pick-runtime', { method: 'POST' });
  // The Go Host has none for a file yet.
  if (response.status === 404 || response.status === 405) throw new AgentApiError('This Gian can’t open a file chooser. Type or paste the path.');
  const body = await agentResponse<{ path?: string; canceled?: boolean }>(response);
  return body.path ?? null;
}

export async function updateAgent(
  agentId: string,
  patch: UpdateAgentInput,
): Promise<UserAgentStatus> {
  const response = await fetch(`/api/agents/${agentId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const body = await response.json() as {
    agent?: UserAgentStatus;
    error?: string;
    code?: string;
    runningSessions?: number;
  };
  if (!response.ok) {
    if (body.code === 'AGENT_HAS_RUNNING_SESSIONS' && typeof body.runningSessions === 'number') {
      throw new Error(`${AGENT_DISABLE_BLOCKED_PREFIX}${body.runningSessions}`);
    }
    throw new Error(body.error ?? `Agent request failed (${response.status})`);
  }
  return cacheAgent(body.agent!);
}

/** Agents › Check again: probe an Agent's custom CLI again after it changed
 *  on disk (the Host trusts it again only after this explicit check). */
export async function recheckAgentRuntime(agentId: string): Promise<UserAgentStatus> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/check-runtime`, { method: 'POST' });
  const { agent } = await agentResponse<{ agent: UserAgentStatus }>(response);
  agentCacheGeneration += 1;
  if (agentCache) {
    agentCache = {
      agents: agentCache.agents.map(candidate => candidate.id === agentId ? agent : candidate),
      expiresAt: agentCache.expiresAt,
    };
  }
  return agent;
}

/**
 * Starts an Agent's own login for one of its kinds of account, in the terminal
 * `termId`. By HTTP and not with `term:spawn`: a Host from before this route
 * reads over a `variant` there without a word, and somebody would sign in to
 * another account than the one they chose. Here it has no such route, and
 * nothing is started.
 */
export async function startAgentLogin(agentId: string, termId: string, variant: LoginChoice): Promise<void> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/login-terminal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ term_id: termId, variant }),
  });
  const body = await response.json().catch(() => null) as { term_id?: string; error?: string; message?: string } | null;
  if (response.ok && body?.term_id === termId) return;
  // No such route: plain words, or the app's own page.
  if (response.ok || response.status === 405 || (response.status === 404 && body?.error !== 'AGENT_NOT_FOUND')) {
    throw new AgentApiError('This Host has no login for a chosen account.', LOGIN_CHOICE_UNKNOWN);
  }
  throw new AgentApiError(body?.message ?? body?.error ?? `Agent request failed (${response.status})`, body?.error);
}

export async function deleteAgent(agentId: string): Promise<void> {
  const response = await fetch(`/api/agents/${agentId}`, { method: 'DELETE' });
  await agentResponse<{ ok: boolean }>(response);
  agentCacheGeneration += 1;
  if (agentCache) {
    agentCache = {
      agents: agentCache.agents.filter(candidate => candidate.id !== agentId),
      expiresAt: agentCache.expiresAt,
    };
  }
}

/** Ask the host to open the native file picker so the user can browse for a
 *  CLI executable instead of typing the path (macOS only; mirrors
 *  `pickWorkspaceFolder`). Resolves to the picked absolute path, or null when
 *  the dialog was canceled. Kind-level: drafts have no Agent id yet. */
export async function pickAgentCliPath(executor: Executor): Promise<string | null> {
  const response = await fetch(`/api/agents/${executor}/pick-cli-path`, { method: 'POST' });
  const body = await response.json().catch(() => ({})) as { path?: string; canceled?: boolean; error?: string };
  if (!response.ok) throw new Error(body.error ?? `pick-cli-path failed: ${response.status}`);
  return body.path ?? null;
}

export async function installAgentCli(executor: Executor): Promise<AgentInstallResult> {
  const response = await fetch(`/api/agents/${executor}/install-cli`, {
    method: 'POST',
  });
  const result = await agentResponse<AgentInstallResult>(response);
  invalidateAgentCache();
  return result;
}

export async function installAgentProxy(executor: Executor): Promise<AgentInstallResult> {
  const response = await fetch(`/api/agents/${executor}/install-proxy`, {
    method: 'POST',
  });
  const result = await agentResponse<AgentInstallResult>(response);
  invalidateAgentCache();
  return result;
}

/** Read-only "newer compatible Proxy release available?" probe (issue #86).
 *  No agent cache update — nothing about the installed state changes. */
export async function checkAgentProxyUpdate(
  executor: Executor,
): Promise<AgentProxyUpdateCheck> {
  const response = await fetch(`/api/agents/${executor}/check-proxy-update`, {
    method: 'POST',
  });
  return agentResponse<AgentProxyUpdateCheck>(response);
}

// ── Agents and Proxies on demand (v0.8.2 WS-4a) ─────────────────────────────
// The download-mode Proxy contract (`docs/releases/0.8.2/proxy-download-mode.md`
// on feat/0.8.2-proxy-download-mode @ dc657e18) plus the BE-1/2 reads the
// Agents page needs. Field names follow that contract and its Host code. Every
// field the contract adds is optional here, so a Host without download mode
// still parses (the page then reads the 0.8.1 projection). Nothing in this
// block caches; the Agents page owns its state.

export type ProxyItemStatus = 'available' | 'downloading' | 'installed' | 'update_available' | 'error';
export type ProxyStage = 'downloading' | 'verifying' | 'extracting' | 'testing' | 'activating';

/** `installation.operation` (Q-PD1): the Host's active or failed operation,
 *  `null` when idle. It survives a reload, so the page restores an in-flight
 *  install, update, rollback or uninstall from it. */
export interface ProxyOperationSnapshot {
  /** `install` | `update` | `uninstall` | `rollback`. */
  kind?: string;
  /** Alias of `kind` kept by the Host for older clients. */
  operation?: string;
  /** A `ProxyStage`, or `error` for a failed operation. */
  stage?: string;
  version?: string;
  bytesDownloaded?: number;
  totalBytes?: number;
  message?: string;
  errorCode?: string;
  errorMessage?: string;
  startedAt?: string;
  updatedAt?: string;
}

export type ProxyItemInstallation = Omit<ProxyCatalogItem['installation'], 'source'> & {
  /** `gian-official` for signed catalog installs; anything else is local (Q-PD9). */
  source: string | null;
  sha256?: string | null;
  latestSha256?: string | null;
  downloadSize?: number | null;
  operation?: ProxyOperationSnapshot | null;
  /** The version Roll back returns to; `null` when there is none (Q-PD4).
   *  Absent on a Host before dc657e18. */
  previousVersion?: string | null;
};

/** One `catalog.items[]` entry with the download-mode fields. */
export interface ProxyItem extends Omit<ProxyCatalogItem, 'installation'> {
  status?: ProxyItemStatus;
  /** Installed version when installed, otherwise the latest. */
  version?: string | null;
  sha256?: string | null;
  error?: { code: string; message: string } | null;
  capabilities?: { launchArgs?: boolean };
  installation: ProxyItemInstallation;
}

export interface ProxyCatalogSource extends ProxyCatalogSourceState {
  /** When the cached signed catalog was issued, if the Host exposes it (Q-PD13). */
  issuedAt?: string | null;
}

/** One `plugins[]` entry of `GET /api/proxies`: the signed catalog's plugin
 *  projection (slim catalog v2, docs/releases/0.8.3/slim-catalog-contract.md).
 *  Only the fields the Web reads. `homepageUrl` is optional and HTTPS; Hosts
 *  before the slim catalog never send it. */
export interface ProxyPluginEntry {
  pluginId: string;
  homepageUrl?: string | null;
}

export interface ProxyListResponse {
  proxies: ProxyCatalogEntry[];
  /** Absent in fixtures and test doubles that predate the slim catalog. */
  plugins?: ProxyPluginEntry[];
  catalog: { source: ProxyCatalogSource; items: ProxyItem[] };
}

/** `GET /api/proxies` read as the download-mode list. */
export async function loadProxyList(): Promise<ProxyListResponse> {
  const response = await fetch('/api/proxies');
  const body = await agentResponse<Partial<ProxyListResponse>>(response);
  return {
    proxies: body.proxies ?? [],
    plugins: Array.isArray(body.plugins)
      ? body.plugins.filter((entry): entry is ProxyPluginEntry => typeof entry?.pluginId === 'string')
      : [],
    catalog: {
      source: body.catalog?.source ?? { id: null, sequence: null, state: 'empty', error: null },
      items: body.catalog?.items ?? [],
    },
  };
}

/** `GET /api/proxies/{id}`: the Host wraps the catalog item in `proxy`. */
export async function loadProxyItem(pluginId: string): Promise<ProxyItem | null> {
  const response = await fetch(`/api/proxies/${encodeURIComponent(pluginId)}`);
  if (response.status === 404) return null;
  const body = await agentResponse<{ proxy?: ProxyItem }>(response);
  return body.proxy ?? null;
}

/** One NDJSON `progress` frame of an install or update. */
export interface ProxyProgressFrame {
  pluginId?: string;
  stage: ProxyStage;
  version?: string;
  bytesDownloaded?: number;
  totalBytes?: number;
  message?: string;
}

export interface ProxyInstallResult {
  installed: boolean;
  status: string;
  plugin?: { pluginId?: string; version?: string };
  receipt?: Record<string, unknown>;
}

const PROXY_STAGES = new Set<string>(['downloading', 'verifying', 'extracting', 'testing', 'activating']);
const MAX_PROXY_FRAME_BYTES = 64 * 1024;
const MAX_PROXY_FRAMES = 20_000;

function proxyNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function proxyText(value: unknown, max = 256): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function proxyProgress(frame: Record<string, unknown>): ProxyProgressFrame | null {
  if (typeof frame.stage !== 'string' || !PROXY_STAGES.has(frame.stage)) return null;
  const progress: ProxyProgressFrame = { stage: frame.stage as ProxyStage };
  const pluginId = proxyText(frame.pluginId);
  const version = proxyText(frame.version);
  const message = proxyText(frame.message, 2048);
  const bytes = proxyNumber(frame.bytesDownloaded);
  const total = proxyNumber(frame.totalBytes);
  if (pluginId) progress.pluginId = pluginId;
  if (version) progress.version = version;
  if (message) progress.message = message;
  if (bytes !== undefined) progress.bytesDownloaded = bytes;
  if (total !== undefined) progress.totalBytes = total;
  return progress;
}

/**
 * Install or update one Proxy (`POST /api/proxies/{id}/install|update`) and
 * read its NDJSON progress (`Accept: application/x-ndjson`). Each `progress`
 * frame goes to `onProgress`; the `result` frame resolves; an `error` frame
 * or an HTTP error rejects with an `AgentApiError` carrying the contract's
 * `code` (CHECKSUM_MISMATCH, NETWORK_UNAVAILABLE, …). A Host that answers
 * with plain JSON instead resolves with that body.
 */
export async function runProxyInstall(
  pluginId: string,
  mode: 'install' | 'update',
  onProgress?: (frame: ProxyProgressFrame) => void,
): Promise<ProxyInstallResult> {
  const response = await fetch(`/api/proxies/${encodeURIComponent(pluginId)}/${mode}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: '{}',
  });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/x-ndjson') || !response.body) {
    const body = await agentResponse<ProxyInstallResult>(response);
    invalidateAgentCache();
    return body;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let frames = 0;
  let result: ProxyInstallResult | null = null;
  const consume = (line: string): void => {
    if (line.trim() === '') return;
    if (new TextEncoder().encode(line).length > MAX_PROXY_FRAME_BYTES) throw new AgentApiError('Proxy progress frame is too large.');
    frames += 1;
    if (frames > MAX_PROXY_FRAMES) throw new AgentApiError('Proxy progress stream exceeded its frame limit.');
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new AgentApiError('Proxy progress stream returned invalid JSON.');
    }
    if (!frame || typeof frame !== 'object') throw new AgentApiError('Proxy progress stream returned an invalid frame.');
    if (frame.type === 'progress') {
      const progress = proxyProgress(frame);
      if (progress) { try { onProgress?.(progress); } catch { /* presentation callback */ } }
      return;
    }
    if (frame.type === 'error') {
      throw new AgentApiError(proxyText(frame.error, 2048) ?? 'Proxy install failed.', proxyText(frame.code, 128));
    }
    if (frame.type === 'result') {
      result = frame as unknown as ProxyInstallResult;
    }
  };
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    pending += decoder.decode(chunk.value, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      consume(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending !== '') consume(pending);
  invalidateAgentCache();
  if (!result) throw new AgentApiError('Proxy progress stream ended without a result.');
  return result;
}

/** Reads a socket message as a `proxy:status` event, or null for anything else. */
export function parseProxyStatusEvent(raw: unknown): ProxyStatusEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const message = raw as { type?: unknown; payload?: unknown };
  if (message.type !== 'proxy:status' || !message.payload || typeof message.payload !== 'object') return null;
  const payload = message.payload as Record<string, unknown>;
  const pluginId = proxyText(payload.pluginId);
  const status = proxyText(payload.status, 64);
  if (!pluginId || !status) return null;
  const event: ProxyStatusEvent = { pluginId, status };
  const stage = proxyText(payload.stage, 64);
  const operation = proxyText(payload.operation, 64);
  const version = proxyText(payload.version);
  const errorCode = proxyText(payload.errorCode, 128);
  const error = proxyText(payload.error, 2048);
  const bytes = proxyNumber(payload.bytesDownloaded);
  const total = proxyNumber(payload.totalBytes);
  if (stage) event.stage = stage;
  if (operation) event.operation = operation;
  if (version) event.version = version;
  if (errorCode) event.errorCode = errorCode;
  if (error) event.error = error;
  if (bytes !== undefined) event.bytesDownloaded = bytes;
  if (total !== undefined) event.totalBytes = total;
  return event;
}

/** What the Host goes through to reach the internet: no address, no port, no name. */
export interface ProxyStatus {
  enabled: boolean;
  source: 'environment' | 'system' | 'none';
  kinds: Record<'http' | 'https' | 'socks' | 'pac', boolean>;
}

/** `GET /api/settings/proxy-status`, only with `features.systemProxyStatus`. Null when it can't be read. */
export async function loadProxyStatus(): Promise<ProxyStatus | null> {
  try {
    const response = await fetch('/api/settings/proxy-status', { cache: 'no-store' });
    const body = response.ok ? await response.json() as Partial<ProxyStatus> | null : null;
    const known = typeof body?.enabled === 'boolean' && !!body.kinds && ['environment', 'system', 'none'].includes(body.source ?? '');
    return known ? body as ProxyStatus : null;
  } catch {
    return null;
  }
}

let lastCapabilities: HostCapabilitiesResponse | null = null;

/** What `loadHostCapabilities` read last, for a page to start from. */
export function peekHostCapabilities(): HostCapabilitiesResponse | null {
  return lastCapabilities;
}

/** `GET /api/capabilities` (BE-1 B9). Null when the Host predates it. */
export async function loadHostCapabilities(): Promise<HostCapabilitiesResponse | null> {
  try {
    const response = await fetch('/api/capabilities');
    const body = response.ok ? await response.json() as Partial<HostCapabilitiesResponse> | null : null;
    return lastCapabilities = body && typeof body === 'object' && body.features ? body as HostCapabilitiesResponse : null;
  } catch {
    return null;
  }
}

interface CapabilitiesAnswer { status: number; ok: boolean; features: Record<string, unknown> | undefined }
let asking: Promise<CapabilitiesAnswer> | null = null;
/** The same question for the gates of Settings: they come at the same moment,
 *  so they share one request. Throws when no answer came. */
function askCapabilities(signal?: AbortSignal): Promise<CapabilitiesAnswer> {
  const ask = async (): Promise<CapabilitiesAnswer> => {
    const response = await fetch('/api/capabilities', { cache: 'no-store', credentials: 'same-origin', ...(signal ? { signal } : {}) });
    const body = await response.json().catch(() => null) as { features?: Record<string, unknown> } | null;
    return { status: response.status, ok: response.ok, features: body?.features };
  };
  return signal ? ask() : asking ??= ask().finally(() => { asking = null; });
}

/** A request that failed, for a caller that has to tell a 404 from the rest. */
const failedWith = (status: number) => Object.assign(new Error(`Request failed (${status})`), { status });

/** One of `features`, for a gate of Settings. A Host from before the question
 *  doesn't have it either; when no usable answer came, it throws. */
export async function hostHasFeature(name: keyof HostFeatures): Promise<boolean> {
  const answer = await askCapabilities();
  if (!answer.ok && answer.status !== 404) throw failedWith(answer.status);
  return answer.ok && answer.features?.[name] === true;
}

/** `GET /api/agents/{id}/impact` (BE-2 B6): the sessions a runtime change stops. */
export async function loadAgentImpact(agentId: string): Promise<AgentImpactResult> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/impact`);
  return agentResponse<AgentImpactResult>(response);
}

// v0.8.2 WS-4c: Agent Launch Command Management (agents-page.md §4–7, BE-1).
// Shapes are the packages/shared launch types; the Host returns secrets
// redacted (`{ key, secret: true, hasValue }`) and masks them in the preview.
// A secret value only ever travels in a PUT body; these helpers never log,
// cache or store a body.

type SharedLaunchConfig = import('@gian/shared').AgentLaunchConfig;
type SharedLaunchCatalog = import('@gian/shared').ProviderLaunchCatalog;
type SharedLaunchValidation = import('@gian/shared').AgentLaunchValidationResult;

/** One environment entry of a launch write; no `value` on a secret keeps the stored one. */
export interface AgentLaunchEnvWrite {
  key: string;
  secret: boolean;
  value?: string;
  /** A secret key kept without a value ("Not set"): never sent with a value. */
  unset?: boolean;
}

export interface AgentLaunchWrite {
  customArgs: string[];
  env: AgentLaunchEnvWrite[];
}

/** `GET /api/agents/{id}/launch`: the redacted launch, the provider catalog and the running count. */
export interface AgentLaunchState {
  agentId: string;
  pluginId: string;
  launch: SharedLaunchConfig;
  catalog: SharedLaunchCatalog;
  runningSessionCount: number;
  /** When Gian installed the managed runtime (RFC 3339); null for a custom runtime or when unknown. */
  runtimeInstalledAt?: string | null;
}

export async function loadAgentLaunch(agentId: string): Promise<AgentLaunchState> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/launch`);
  return agentResponse<AgentLaunchState>(response);
}

/** `GET /api/proxies/{pluginId}/launch-catalog`: locked and suggested flags and keys. */
export async function loadProviderLaunchCatalog(pluginId: string): Promise<SharedLaunchCatalog> {
  const response = await fetch(`/api/proxies/${encodeURIComponent(pluginId)}/launch-catalog`);
  return agentResponse<SharedLaunchCatalog>(response);
}

export type AgentLaunchSaveResult =
  | { kind: 'saved'; agent: UserAgentStatus; stoppedSessions: number }
  /** 400 with the Host's field-level validation (LOCKED_ARG, LOCKED_ENV, …). */
  | { kind: 'invalid'; validation: SharedLaunchValidation; message: string };

/**
 * `PUT /api/agents/{id}/launch`. A validation failure resolves as `invalid`
 * so the editor can map it onto its rows; any other failure rejects.
 */
export async function saveAgentLaunch(
  agentId: string,
  write: AgentLaunchWrite & { restartSessions?: boolean },
): Promise<AgentLaunchSaveResult> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/launch`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(write),
  });
  if (response.status === 400) {
    const body = await response.json().catch(() => null) as { error?: string; validation?: SharedLaunchValidation } | null;
    if (body?.validation) return { kind: 'invalid', validation: body.validation, message: body.error ?? '' };
    throw new AgentApiError(body?.error ?? 'Agent request failed (400)');
  }
  const body = await agentResponse<{ agent: UserAgentStatus; stoppedSessions?: number }>(response);
  return { kind: 'saved', agent: cacheAgent(body.agent), stoppedSessions: body.stoppedSessions ?? 0 };
}

/** The draft a preview or probe is computed for (never a secret value). */
export interface AgentLaunchDraftRequest {
  launch?: AgentLaunchWrite;
  runtime?: { kind: 'managed' } | { kind: 'custom'; path: string };
}

/** `POST /api/agents/{id}/launch-preview`: the effective command, secrets masked by the Host. */
export async function previewAgentLaunch(agentId: string, draft: AgentLaunchDraftRequest): Promise<import('@gian/shared').AgentLaunchPreview> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/launch-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(draft),
  });
  return agentResponse<import('@gian/shared').AgentLaunchPreview>(response);
}

/** `POST /api/agents/{id}/probe`: the runtime's `--version` with a code (V1–V7). */
export async function probeAgentLaunch(agentId: string, draft: AgentLaunchDraftRequest): Promise<import('@gian/shared').AgentProbeResult> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/probe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(draft),
  });
  return agentResponse<import('@gian/shared').AgentProbeResult>(response);
}
// ── end of Agents and Proxies on demand (v0.8.2 WS-4a) ──────────────────────

export async function loadSlashCommands(
  executor: 'claude' | 'codex',
  workspaceId?: string,
  agentId?: string | null,
): Promise<import('@gian/shared').SlashCommand[]> {
  const params = new URLSearchParams();
  if (workspaceId) params.set('workspace', workspaceId);
  if (agentId) params.set('agent', agentId);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  const url = `/api/proxy/${executor}/slash${query}`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const body = (await res.json()) as { commands?: import('@gian/shared').SlashCommand[] };
  return body.commands ?? [];
}

export async function loadSessionSlashCommands(
  sessionId: string,
): Promise<import('@gian/shared').SlashCommand[]> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/slash`);
  if (!res.ok) return [];
  const body = (await res.json()) as { commands?: import('@gian/shared').SlashCommand[] };
  return body.commands ?? [];
}

export async function loadNativeConfig(
  sessionId: string,
): Promise<{
  state: import('@gian/shared').ExecutorConfigState;
  options: import('@gian/shared').NativeConfigOption[];
} | null> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/native-config`);
  if (!res.ok) return null;
  return (await res.json()) as {
    state: import('@gian/shared').ExecutorConfigState;
    options: import('@gian/shared').NativeConfigOption[];
  };
}

export interface FileDiffResult {
  diff: string;
  /** True when the host capped the patch at its safe-output prefix. The
   *  working-tree /diff route does not truncate today, but the history route
   *  does — keep the flag wired so a future cap surfaces instead of silently
   *  rendering a partial patch. */
  truncated: boolean;
}

export async function loadDiff(
  workingTreeId: string,
  path: string,
  scope: ChangeScope = 'all',
  sha?: string | null,
  base?: string | null,
  sessionId?: string | null,
  turn?: number | null,
  /** Last-turn only: the producing root of a cross-tree entry, so the host
   *  can disambiguate same-named paths and skip viewed-tree fallbacks. */
  root?: string | null,
): Promise<FileDiffResult> {
  const params = new URLSearchParams({ path });
  if (scope !== 'all') params.set('scope', scope);
  if (scope === 'commit' && sha) params.set('sha', sha);
  if (scope === 'branch' && base) params.set('base', base);
  if (scope === 'lastturn' && sessionId) params.set('session', sessionId);
  if (scope === 'lastturn' && turn != null) params.set('turn', String(turn));
  if (scope === 'lastturn' && root) params.set('root', root);
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/diff?${params.toString()}`);
  // Throws on failure (Phase 3b): the diff view's loading→fill-or-fail timing
  // must distinguish a failed load (error state + retry) from an empty diff.
  if (!res.ok) throw new Error(`Diff load failed (${res.status})`);
  const body = (await res.json()) as { diff: string; truncated?: boolean };
  return { diff: body.diff ?? '', truncated: body.truncated === true };
}

export interface WorkspacePatch {
  name?: string;
  pinned?: boolean;
}

export interface CreateWorkspaceResult {
  workspace: Workspace | null;
  notes: string[];
  error?: string;
}

export interface CreateWorkspaceOptions {
  /** Optional git remote URL to clone — ignored when `path` is set. */
  gitRemote?: string;
  /** Absolute path (~ allowed) to adopt as workspace as-is. When set, no
   *  mkdir/git-init/clone happens; the dir is used verbatim. */
  path?: string;
}

export interface PickFolderResult {
  /** Absolute POSIX path the user selected, or undefined when canceled. */
  path?: string;
  /** True when the native dialog was dismissed by the user. */
  canceled?: boolean;
  /** Set when the host couldn't run the picker (e.g. non-macOS host). */
  error?: string;
}

export async function pickWorkspaceFolder(): Promise<PickFolderResult> {
  const res = await fetch('/api/workspaces/pick-folder', { method: 'POST' });
  const body = (await res.json().catch(() => ({}))) as PickFolderResult;
  if (!res.ok) {
    return { error: body.error ?? `Picker failed: ${res.status}` };
  }
  return body;
}

export async function createWorkspace(
  name: string,
  options: CreateWorkspaceOptions = {},
): Promise<CreateWorkspaceResult> {
  const res = await fetch('/api/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      ...(options.gitRemote ? { git_remote: options.gitRemote } : {}),
      ...(options.path ? { path: options.path } : {}),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { workspace?: Workspace; notes?: string[]; error?: string };
  if (!res.ok) {
    return { workspace: null, notes: body.notes ?? [], error: body.error ?? `Create failed: ${res.status}` };
  }
  return { workspace: body.workspace ?? null, notes: body.notes ?? [] };
}

export interface CloneWorkspaceRepoResult {
  /** Absolute path the repo was cloned into (<workspace_root>/<name>). */
  path?: string;
  /** Directory name used for the clone (form name, else URL-derived). */
  name?: string;
  error?: string;
}

/** Clone-only: materialize a git remote under the workspace root WITHOUT
 *  registering a workspace (issue #57 new-workspace form). The form fills
 *  its path field from the result; Create then adopts that path. */
export async function cloneWorkspaceRepo(
  gitRemote: string,
  name?: string,
): Promise<CloneWorkspaceRepoResult> {
  const res = await fetch('/api/workspaces/clone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ git_remote: gitRemote, ...(name ? { name } : {}) }),
  });
  const body = (await res.json().catch(() => ({}))) as CloneWorkspaceRepoResult;
  if (!res.ok) {
    return { error: body.error ?? `Clone failed: ${res.status}` };
  }
  return body;
}

export async function loadClaudeMd(workspaceId: string): Promise<string> {
  const res = await fetch(`/api/workspaces/${workspaceId}/claude_md`);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `CLAUDE.md load failed (${res.status})`);
  }
  const body = (await res.json()) as { content: string };
  return body.content ?? '';
}

/** Saves an edited text file inside a working tree (the editor's ⌘S).
 *  `baseSha256` is the hash of what the editor loaded: a file changed on
 *  disk since is refused (409) instead of overwritten. */
export async function writeWorkingTreeFile(
  workingTreeId: string,
  path: string,
  content: string,
  baseSha256: string | null,
): Promise<{ ok: true; sha256: string } | { ok: false; status: number; error: string }> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/file`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content, ...(baseSha256 ? { base_sha256: baseSha256 } : {}) }),
  });
  const body = await res.json().catch(() => ({})) as { sha256?: string; error?: string };
  if (!res.ok || typeof body.sha256 !== 'string') {
    return { ok: false, status: res.status, error: typeof body.error === 'string' ? body.error : `Save failed (${res.status})` };
  }
  return { ok: true, sha256: body.sha256 };
}

export async function saveClaudeMd(workspaceId: string, content: string): Promise<boolean> {
  const res = await fetch(`/api/workspaces/${workspaceId}/claude_md`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  return res.ok;
}

export async function updateWorkspace(id: string, patch: WorkspacePatch): Promise<Workspace | null> {
  const res = await fetch(`/api/workspaces/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) return null;
  return (await res.json()) as Workspace;
}

export async function deleteWorkspace(id: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/api/workspaces/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({ error: 'Unknown error' }))) as { error?: string };
    return { ok: false, error: body.error ?? `Delete failed: ${res.status}` };
  }
  return { ok: true };
}

export async function reorderWorkspaces(ids: string[]): Promise<void> {
  await fetch('/api/workspaces/reorder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
}

/** Sidebar drag reorder (2026-08-29): persist a session scope's manual order —
 *  `workspace` = a Sessions rail workspace group (parentId null = unfiled),
 *  `task` = a Tasks rail subtask list. Returns false on failure. */
export async function reorderSessions(
  scope: 'workspace' | 'task',
  parentId: string | null,
  ids: string[],
): Promise<boolean> {
  try {
    const res = await fetch('/api/sessions/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope, parentId, ids }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function reopenSubtask(sessionId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/sessions/${sessionId}/reopen`, { method: 'POST' });
    return res.ok;
  } catch {
    return false;
  }
}

export async function mergeSession(id: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/api/sessions/${id}/merge`, { method: 'POST' });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: body.error ?? `Merge failed: ${res.status}` };
  }
  return { ok: true };
}

export async function dropSession(id: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/api/sessions/${id}/drop`, { method: 'POST' });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: body.error ?? `Drop failed: ${res.status}` };
  }
  return { ok: true };
}

export async function loadSettings(): Promise<SystemConfig | null> {
  const res = await fetch('/api/settings');
  if (!res.ok) return null;
  return (await res.json()) as SystemConfig;
}

export async function loadTerminalOptions(): Promise<TerminalOptions> {
  const res = await fetch('/api/settings/terminal-options');
  if (!res.ok) throw new Error(`Failed to load terminal options (${res.status})`);
  return (await res.json()) as TerminalOptions;
}

export async function saveSettings(partial: Partial<SystemConfig>): Promise<SystemConfig | null> {
  const res = await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(partial),
  });
  if (!res.ok) return null;
  if (partial.translation) window.dispatchEvent(new Event('gian:translation-settings'));
  return (await res.json()) as SystemConfig;
}

/**
 * Fetch the WS auth token for the current login. The login cookie is
 * httpOnly so JS cannot read it directly; this endpoint echoes it back in
 * the JSON body. Returns null if not authenticated (caller should re-login).
 */
export async function fetchWsToken(): Promise<string | null> {
  try {
    const res = await fetch('/api/auth/ws-token');
    if (!res.ok) return null;
    const body = (await res.json()) as { token?: string };
    return body.token ?? null;
  } catch {
    return null;
  }
}

export async function whoAmI(): Promise<{ user: string } | null> {
  try {
    const res = await fetch('/api/auth/me');
    if (res.ok) return (await res.json()) as { user: string };
    if (res.status === 401) return null;
    return { user: 'dev' };
  } catch {
    return { user: 'dev' };
  }
}

export async function login(username: string, password: string): Promise<{ user: string } | null> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) return null;
  return (await res.json()) as { user: string };
}

export async function logout(): Promise<void> {
  await fetch('/api/auth/logout', { method: 'POST' });
}

// ---------------------------------------------------------------------------
// Workspace Config tab — repository info + worktrees
// ---------------------------------------------------------------------------

export interface PendingGitOp { kind: 'merge' | 'rebase' | 'cherry-pick' | 'revert' }

export interface RepoInfo {
  git: {
    isRepo: boolean;
    remote: string | null;
    /** Set when the workspace tree is mid-merge / mid-rebase / etc. — surfaces
     *  in the Git tab so the user knows why git operations are stuck. */
    pendingOp: PendingGitOp | null;
  };
  claudeMd: { exists: boolean; lines: number; mtime: string | null };
}

export interface WorkspaceTree {
  id: string;
  kind: 'main' | 'worktree';
  label: string;
  path: string;
  branch: string | null;
  isDirty: boolean;
  modifiedCount: number;
  claudeMd: { exists: boolean; lines: number; mtime: string | null };
  session?: { id: string; name: string | null };
}

export async function loadRepoInfo(workspaceId: string): Promise<RepoInfo | null> {
  const res = await fetch(`/api/workspaces/${workspaceId}/repo-info`);
  if (!res.ok) return null;
  // The Go Host says `isGit`, and what is unfinished in one word.
  const { git, claudeMd } = (await res.json()) as {
    git: { isRepo?: boolean; isGit?: boolean; remote?: string | null; pendingOp?: PendingGitOp | PendingGitOp['kind'] | null };
    claudeMd: RepoInfo['claudeMd'];
  };
  return {
    git: {
      isRepo: git.isRepo ?? git.isGit ?? false,
      remote: git.remote ?? null,
      pendingOp: typeof git.pendingOp === 'string' ? { kind: git.pendingOp } : git.pendingOp ?? null,
    },
    claudeMd,
  };
}

export async function loadWorkspaceTrees(workspaceId: string): Promise<WorkspaceTree[]> {
  const res = await fetch(`/api/workspaces/${workspaceId}/trees`);
  if (!res.ok) return [];
  return (await res.json()) as WorkspaceTree[];
}

// ---------------------------------------------------------------------------
// Workspace Git tab — branches, remote branches, fetch
// ---------------------------------------------------------------------------

export interface LocalBranch {
  name: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  lastCommit: { hash: string; subject: string; age: string } | null;
  /** Absolute path of the worktree that has this branch checked out, or null. */
  worktreePath: string | null;
  /** True for branches auto-created by Gian worktree sessions — currently
   *  `worktree/*` (and legacy `gian/*` from older sessions). */
  isWorktreeBranch: boolean;
  /** Set when worktreePath corresponds to a Gian session's worktree. */
  session: { id: string; name: string | null } | null;
}

export async function loadBranches(workspaceId: string): Promise<LocalBranch[]> {
  const res = await fetch(`/api/workspaces/${workspaceId}/branches`);
  if (!res.ok) return [];
  return (await res.json()) as LocalBranch[];
}

export async function fetchRemotes(workspaceId: string): Promise<{ ok: boolean; fetchedAt?: string; error?: string }> {
  const res = await fetch(`/api/workspaces/${workspaceId}/fetch`, { method: 'POST' });
  const body = await res.json().catch(() => ({} as Record<string, unknown>));
  if (!res.ok) {
    const err = (body as { error?: string }).error;
    return { ok: false, error: err ?? `Fetch failed (${res.status})` };
  }
  return body as { ok: boolean; fetchedAt: string };
}

export async function abortPendingGitOp(workspaceId: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/api/workspaces/${workspaceId}/abort-merge`, { method: 'POST' });
  const body = await res.json().catch(() => ({} as Record<string, unknown>));
  if (!res.ok) return { ok: false, error: (body as { error?: string }).error ?? `Abort failed (${res.status})` };
  return { ok: true };
}

export interface UploadedAttachment {
  path: string;
  name: string;
  size: number;
  mime: string;
}

export async function uploadAttachment(
  sessionId: string,
  blob: Blob,
  filename: string,
): Promise<UploadedAttachment> {
  const form = new FormData();
  form.set('file', blob, filename);
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/attachments`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    // What the Host says, in words: the file's chip shows it.
    const why = await readErrorMessage(res);
    throw new Error(why === `HTTP ${res.status}` ? `upload failed (${res.status})` : why);
  }
  return (await res.json()) as UploadedAttachment;
}

export async function openFileWith(
  workingTreeId: string,
  path: string,
  editorId?: string,
): Promise<{ ok: true } | { error: string }> {
  return postOpen(workingTreeId, { path, ...(editorId ? { editor_id: editorId } : {}) });
}

/** Reveal a working tree in the OS file manager (Finder). Moved here from
 *  the inline fetch in spaces-git-pane.tsx (Phase 3b, inventory §4.1). */
export async function revealWorkingTree(
  workingTreeId: string,
): Promise<{ ok: true } | { error: string }> {
  const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/reveal`, {
    method: 'POST',
  });
  if (res.ok) return { ok: true };
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return { error: body.error ?? `Reveal failed (${res.status})` };
}

/** Open a file with a named macOS application (from `loadApps`). */
export async function openFileWithApp(
  workingTreeId: string,
  path: string,
  app: string,
): Promise<{ ok: true } | { error: string }> {
  return postOpen(workingTreeId, { path, app });
}

/** Open a file with a fixed system opener: system default, reveal in Finder,
 *  or a Terminal at the file's folder. ('browser' is handled client-side.) */
export async function openFileBuiltin(
  workingTreeId: string,
  path: string,
  builtin: 'default' | 'finder' | 'terminal',
): Promise<{ ok: true } | { error: string }> {
  return postOpen(workingTreeId, { path, builtin });
}

async function postOpen(
  workingTreeId: string,
  body: { path: string; editor_id?: string; app?: string; builtin?: string },
): Promise<{ ok: true } | { error: string }> {
  return postOpenResponse(
    `/api/working_trees/${encodeURIComponent(workingTreeId)}/open`,
    body,
  );
}

/** Open an already-displayed attachment (absolute path under Host attachments). */
export async function openAbsoluteFile(
  path: string,
  body: { editor_id?: string; app?: string; builtin?: string },
): Promise<{ ok: true } | { error: string }> {
  return postOpenResponse('/api/files/open', { path, ...body });
}

async function postOpenResponse(
  url: string,
  body: { path: string; editor_id?: string; app?: string; builtin?: string },
): Promise<{ ok: true } | { error: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return { ok: true };
  try {
    const data = (await res.json()) as { error?: unknown; message?: unknown } | null;
    const message =
      typeof data?.error === 'string' && data.error.trim() ? data.error.trim()
      : typeof data?.message === 'string' && data.message.trim() ? data.message.trim()
      : `Failed to open file (HTTP ${res.status})`;
    return { error: message };
  } catch {
    return { error: `Failed to open file (HTTP ${res.status})` };
  }
}

/** Installed applications for the "Open with…" menu (macOS; [] elsewhere). */
export async function loadApps(): Promise<string[]> {
  try {
    const res = await fetch('/api/apps');
    if (!res.ok) return [];
    const body = (await res.json()) as { apps?: string[] };
    return body.apps ?? [];
  } catch {
    return [];
  }
}

/** Flat, recursive list of every file path in the working tree (for the
 *  FILES panel search box). Returns [] on error. */
export async function loadAllFiles(workingTreeId: string): Promise<string[]> {
  try {
    const res = await fetch(`/api/working_trees/${encodeURIComponent(workingTreeId)}/files`);
    if (!res.ok) return [];
    const body = (await res.json()) as { files?: string[] };
    return body.files ?? [];
  } catch {
    return [];
  }
}

// ── Conversation-bound Schedules (Issue #51 / ADR-0053, contract M/N/L) ─────
// Reads are plain GETs; every write carries a stable `Idempotency-Key` header
// minted once per logical user command (the operation layer mints it at
// dispatch time) and errors arrive in the closed
// `{ error: { code, message, retryable } }` envelope.

export class ScheduleApiError extends Error {
  readonly code: import('@gian/shared').ScheduleErrorCode;
  readonly status: number;
  readonly retryable: boolean;

  constructor(input: { code: import('@gian/shared').ScheduleErrorCode; message: string; status: number; retryable?: boolean }) {
    super(input.message);
    this.name = 'ScheduleApiError';
    this.code = input.code;
    this.status = input.status;
    this.retryable = input.retryable ?? false;
  }
}

async function scheduleResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as
    | (T & { error?: string | { code?: import('@gian/shared').ScheduleErrorCode; message?: string; retryable?: boolean } })
    | null;
  if (!response.ok) {
    // Some refusals of the Go Host are plain words (`{ error: "..." }`).
    const error = typeof body?.error === 'string' ? { message: body.error } : body?.error;
    throw new ScheduleApiError({
      code: error?.code ?? 'INTERNAL_ERROR',
      message: error?.message || `Schedule request failed (${response.status})`,
      status: response.status,
      retryable: error?.retryable,
    });
  }
  return body as T;
}

export interface ScheduleListQuery {
  statuses?: import('@gian/shared').ScheduleStatus[];
  cursor?: string | null;
  limit?: number;
}

export async function loadSchedules(query: ScheduleListQuery = {}): Promise<import('@gian/shared').ScheduleListResponse> {
  const params = new URLSearchParams();
  if (query.statuses && query.statuses.length > 0) params.set('status', query.statuses.join(','));
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const suffix = params.size ? `?${params.toString()}` : '';
  const response = await fetch(`/api/schedules${suffix}`);
  return scheduleResponse<import('@gian/shared').ScheduleListResponse>(response);
}

export async function loadSchedule(scheduleId: string): Promise<import('@gian/shared').Schedule> {
  const response = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}`);
  return scheduleResponse<import('@gian/shared').Schedule>(response);
}

export async function loadScheduleRuns(
  scheduleId: string,
  query: { cursor?: string | null; limit?: number } = {},
): Promise<import('@gian/shared').ScheduleRunListResponse> {
  const params = new URLSearchParams();
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const suffix = params.size ? `?${params.toString()}` : '';
  const response = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}/runs${suffix}`);
  return scheduleResponse<import('@gian/shared').ScheduleRunListResponse>(response);
}

export interface ScheduleCreateInput {
  idempotencyKey: string;
  name: string;
  prompt: string;
  trigger: import('@gian/shared').ScheduleTrigger;
  timezone: string;
  misfirePolicy: import('@gian/shared').ScheduleMisfirePolicy;
  controlSessionId: string;
  target: { kind: 'bot'; botId: string; sessionId: string } | { kind: 'session'; sessionId: string };
}

async function readErrorMessage(response: Response): Promise<string> {
  let message = `HTTP ${response.status}`;
  try {
    const body = await response.json() as { error?: string | { message?: string } };
    if (typeof body.error === 'string' && body.error) message = body.error;
    else if (body.error && typeof body.error === 'object' && body.error.message) message = body.error.message;
  } catch { /* ignore */ }
  return message;
}

export async function createSchedule(
  input: ScheduleCreateInput,
): Promise<import('@gian/shared').Schedule> {
  const response = await fetch('/api/schedules', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'Idempotency-Key': input.idempotencyKey,
    },
    body: JSON.stringify({
      name: input.name,
      prompt: input.prompt,
      trigger: input.trigger,
      timezone: input.timezone,
      misfire_policy: input.misfirePolicy,
      control_session_id: input.controlSessionId,
      target: input.target,
    }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return await response.json() as import('@gian/shared').Schedule;
}

export async function deleteSchedule(
  scheduleId: string,
  input: { idempotencyKey: string },
): Promise<void> {
  const response = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
    method: 'DELETE',
    headers: {
      'Idempotency-Key': input.idempotencyKey,
    },
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
}

export interface ScheduleUpdateInput {
  expectedRevision: number;
  idempotencyKey: string;
  name?: string;
  prompt?: string;
  trigger?: import('@gian/shared').ScheduleTrigger;
  timezone?: string;
  misfirePolicy?: import('@gian/shared').ScheduleMisfirePolicy;
}

export async function updateSchedule(
  scheduleId: string,
  input: ScheduleUpdateInput,
): Promise<import('@gian/shared').Schedule> {
  const body: Record<string, unknown> = { expected_revision: input.expectedRevision };
  if (input.name !== undefined) body.name = input.name;
  if (input.prompt !== undefined) body.prompt = input.prompt;
  if (input.trigger !== undefined) body.trigger = input.trigger;
  if (input.timezone !== undefined) body.timezone = input.timezone;
  if (input.misfirePolicy !== undefined) body.misfire_policy = input.misfirePolicy;
  const response = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
    body: JSON.stringify(body),
  });
  return scheduleResponse<import('@gian/shared').Schedule>(response);
}

export type ScheduleActionKind = 'pause' | 'resume' | 'run' | 'archive';

/** pause/resume/archive return the updated Schedule; run returns the created
 *  (or converged) canonical ScheduleRun. */
export async function scheduleAction(
  scheduleId: string,
  action: ScheduleActionKind,
  input: { idempotencyKey: string; expectedRevision?: number },
): Promise<import('@gian/shared').Schedule | import('@gian/shared').ScheduleRun> {
  const body: Record<string, unknown> = {};
  if (input.expectedRevision !== undefined) body.expected_revision = input.expectedRevision;
  const response = await fetch(
    `/api/schedules/${encodeURIComponent(scheduleId)}/${action}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
      body: JSON.stringify(body),
    },
  );
  const done = await scheduleResponse<import('@gian/shared').Schedule | import('@gian/shared').ScheduleRun | { run: import('@gian/shared').ScheduleRun }>(response);
  // The Go Host answers a run with `{ run }`.
  return 'run' in done ? done.run : done;
}

export async function loadScheduleConfirmations(
  query: { status?: import('@gian/shared').ScheduleConfirmationStatus; limit?: number } = {},
): Promise<import('@gian/shared').ScheduleConfirmation[]> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const suffix = params.size ? `?${params.toString()}` : '';
  const response = await fetch(`/api/schedule-confirmations${suffix}`);
  const body = await scheduleResponse<{ confirmations: import('@gian/shared').ScheduleConfirmation[] }>(response);
  return body.confirmations;
}

export async function resolveScheduleConfirmation(
  confirmationId: string,
  decision: 'approve' | 'reject',
  expectedInbox?: { id: string; generation: number },
): Promise<import('@gian/shared').ScheduleConfirmation> {
  const response = await fetch(
    `/api/schedule-confirmations/${encodeURIComponent(confirmationId)}/resolve`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decision,
        ...(expectedInbox ? { expected_inbox: expectedInbox } : {}),
      } satisfies import('@gian/shared').ScheduleConfirmationResolveRequest),
    },
  );
  return scheduleResponse<import('@gian/shared').ScheduleConfirmation>(response);
}

// ---------------------------------------------------------------------------
// Inbox (Issue #53 / 0.6.7) — the Inbox's own read-state endpoints. Business
// decisions (approve/answer/…) stay on their domain operation; they are NOT
// Inbox endpoints. Errors arrive as `{ error, message }` with 404/409/400.
// ---------------------------------------------------------------------------

export class InboxApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(input: { code: string; message: string; status: number }) {
    super(input.message);
    this.name = 'InboxApiError';
    this.code = input.code;
    this.status = input.status;
  }
}

async function inboxResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as
    | (T & { error?: string; message?: string })
    | null;
  if (!response.ok) {
    throw new InboxApiError({
      code: body?.error ?? 'inbox_request_failed',
      message: body?.message ?? `Inbox request failed (${response.status})`,
      status: response.status,
    });
  }
  return body as T;
}

/** One item's current canonical state — the decision-time freshness re-read. */
export async function loadInboxItem(
  id: string,
  signal?: AbortSignal,
): Promise<import('@gian/shared').InboxItemPublic> {
  const response = await fetch(`/api/inbox/${encodeURIComponent(id)}`, { signal });
  const body = await inboxResponse<unknown>(response);
  if (!isInboxItemPublic(body)) {
    throw new InboxApiError({ code: 'invalid_response', message: 'Inbox detail response had an invalid shape.', status: 200 });
  }
  return body;
}

/** Mark exactly the observed generation read. A stale generation is a 409
 *  `stale`: it is never tried again against the latest item. */
export async function markInboxRead(
  id: string,
  generation: number,
): Promise<import('@gian/shared').InboxItemPublic> {
  const response = await fetch(`/api/inbox/${encodeURIComponent(id)}/read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ generation }),
  });
  const body = await inboxResponse<unknown>(response);
  if (!isInboxItemPublic(body)) {
    throw new InboxApiError({ code: 'invalid_response', message: 'Inbox read response had an invalid shape.', status: 200 });
  }
  return body;
}

// ---------------------------------------------------------------------------
// Search (Issue #168 / 0.6.7, contract: shared/search.ts). The UI never
// interpolates query text into anything but URL parameters; ranges are
// UTF-16 offsets into the returned snippet/original text. A stale cursor is
// 409 `stale_cursor` — the caller restarts the query from the top.
// ---------------------------------------------------------------------------

export class SearchApiError extends Error {
  readonly code: import('@gian/shared').SearchFailureCode | 'invalid_response' | 'http';
  readonly status: number;

  constructor(input: { code: SearchApiError['code']; message: string; status: number }) {
    super(input.message);
    this.name = 'SearchApiError';
    this.code = input.code;
    this.status = input.status;
  }
}

async function searchResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as
    | (T & { error?: string | { code?: string; message?: string }; message?: string })
    | null;
  if (!response.ok) {
    const raw = body?.error;
    const code = typeof raw === 'string' ? raw : raw?.code;
    const message = (typeof raw === 'object' ? raw?.message : undefined) ?? body?.message
      ?? `Search request failed (${response.status})`;
    throw new SearchApiError({
      code: (code as SearchApiError['code']) ?? 'http',
      message,
      status: response.status,
    });
  }
  return body as T;
}

function isSearchCoverage(value: unknown): value is import('@gian/shared').SearchCoverage {
  if (!value || typeof value !== 'object') return false;
  const coverage = value as Record<string, unknown>;
  return ['ready', 'building', 'partial', 'error'].includes(String(coverage.state))
    && typeof coverage.complete === 'boolean'
    && typeof coverage.indexed === 'number'
    && typeof coverage.pending === 'number';
}

function isSearchResult(value: unknown): value is import('@gian/shared').SearchResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return typeof result.id === 'string'
    && typeof result.kind === 'string'
    && typeof result.title === 'string'
    && Array.isArray(result.ranges)
    && !!result.target && typeof result.target === 'object'
    && typeof result.updated_at === 'string'
    && typeof result.archived === 'boolean';
}

export interface GlobalSearchQuery {
  q: string;
  types?: import('@gian/shared').SearchBusinessKind[];
  workspaceId?: string | null;
  includeArchived?: boolean;
  limit?: number;
  cursor?: string | null;
}

export async function searchGlobal(
  query: GlobalSearchQuery,
  signal?: AbortSignal,
): Promise<import('@gian/shared').SearchPage> {
  const params = new URLSearchParams({ q: query.q });
  if (query.types && query.types.length > 0) params.set('types', query.types.join(','));
  if (query.workspaceId) params.set('workspace_id', query.workspaceId);
  if (query.includeArchived) params.set('include_archived', '1');
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  const response = await fetch(`/api/search?${params.toString()}`, { signal });
  const body = await searchResponse<unknown>(response);
  if (!body || typeof body !== 'object'
    || !Array.isArray((body as { results?: unknown }).results)
    || !(body as { results: unknown[] }).results.every(isSearchResult)
    || !isSearchCoverage((body as { coverage?: unknown }).coverage)) {
    throw new SearchApiError({ code: 'invalid_response', message: 'Search response had an invalid shape.', status: 200 });
  }
  return body as import('@gian/shared').SearchPage;
}

export interface SessionFindQuery {
  q: string;
  limit?: number;
  cursor?: string | null;
}

export async function findInSession(
  sessionId: string,
  query: SessionFindQuery,
  signal?: AbortSignal,
): Promise<import('@gian/shared').FindPage> {
  const params = new URLSearchParams({ q: query.q });
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  const response = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/find?${params.toString()}`,
    { signal },
  );
  const body = await searchResponse<unknown>(response);
  if (!body || typeof body !== 'object'
    || !Array.isArray((body as { matches?: unknown }).matches)
    || typeof (body as { total?: unknown }).total !== 'number'
    || typeof (body as { total_complete?: unknown }).total_complete !== 'boolean'
    || !isSearchCoverage((body as { coverage?: unknown }).coverage)) {
    throw new SearchApiError({ code: 'invalid_response', message: 'Find response had an invalid shape.', status: 200 });
  }
  return body as import('@gian/shared').FindPage;
}

export interface SearchContextQuery {
  turnId?: string | null;
  turn?: number | null;
  before?: number;
  after?: number;
  documentId?: string | null;
  textRevision?: string | null;
}

export async function loadSearchContext(
  sessionId: string,
  query: SearchContextQuery,
  signal?: AbortSignal,
): Promise<import('@gian/shared').SearchContextPage> {
  const params = new URLSearchParams();
  if (query.turnId) params.set('turn_id', query.turnId);
  if (query.turn !== undefined && query.turn !== null) params.set('turn', String(query.turn));
  if (query.before !== undefined) params.set('before', String(query.before));
  if (query.after !== undefined) params.set('after', String(query.after));
  if (query.documentId) params.set('document_id', query.documentId);
  if (query.textRevision) params.set('text_revision', query.textRevision);
  const response = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/context?${params.toString()}`,
    { signal },
  );
  const body = await searchResponse<unknown>(response);
  if (!body || typeof body !== 'object'
    || !Array.isArray((body as { events?: unknown }).events)
    || !(body as { session?: unknown }).session
    || !(body as { window?: unknown }).window
    || typeof (body as { history_complete?: unknown }).history_complete !== 'boolean') {
    throw new SearchApiError({ code: 'invalid_response', message: 'Context response had an invalid shape.', status: 200 });
  }
  return body as import('@gian/shared').SearchContextPage;
}

// ---- Bots and assistants (`/api/pa/*`) -------------------------------------
// Reads go through `loadPaResource`; every write is its own function below,
// run by a registered `bot.*` operation (operations/bots.ts), never called
// from a view directly.

type BotView = import('./bots/bots-client.js').BotView;
type BotEvent = import('./bots/bots-client.js').BotEvent;
type HostAsk = import('./bots/bots-client.js').HostAsk;
type BotConnector = import('./bots/bots-client.js').BotConnector;

/** A read under `/api/pa/` (bots, their Activity and tasks, memory,
 *  connectors, settings, assistant jobs). */
export async function loadPaResource<T>(path: string, signal?: AbortSignal): Promise<T> {
  if (!path.startsWith('/api/pa/')) throw new Error('Only bot and assistant reads go through this transport.');
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) throw failedWith(response.status);
  return await response.json() as T;
}

async function paWrite<T>(path: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => undefined) as (T & { error?: unknown }) | undefined;
  if (!response.ok || !result) {
    throw new Error(typeof result?.error === 'string' ? result.error : `Request failed (${response.status})`);
  }
  return result;
}

const paBotPath = (botId: string) => `/api/pa/bots/${encodeURIComponent(botId)}`;

export function createPaBot(input: { name: string; agentId: string; instructions: string; workspaceId?: string; icon?: string; color?: string }): Promise<{ bot: BotView; conversationError?: string }> {
  return paWrite('/api/pa/bots', 'POST', input);
}

export function ensurePaBotConversation(botId: string): Promise<{ bot: BotView }> {
  return paWrite(`${paBotPath(botId)}/conversation`, 'POST', {});
}

/** A sent message's picture, by entry (owner entries only; images only:
 *  uploads, or pictures forwarded by their path). For `<img src>` and the
 *  lightbox — a plain GET the Host serves read-only, nothing to dispatch. */
export function paChannelAttachmentUrl(channelId: string, entryId: string, ref: string): string {
  return `/api/pa/channels/${encodeURIComponent(channelId)}/entries/${encodeURIComponent(entryId)}/attachments/${encodeURIComponent(ref)}`;
}

/** The owner's message to a bot, with the IM composer's chips (`items`,
 *  `context_items`, `composer_document`) when it has any. */
export function sendPaBotMessage(botId: string, text: string, key: string,
  fields: import('./im-composer/model.js').ComposerSendFields = {}): Promise<{ event: BotEvent }> {
  return paWrite(`${paBotPath(botId)}/messages`, 'POST', { text, key, ...fields });
}

export type PaBotAskAnswer = string | { optionId: string };

export function answerPaBotAsk(botId: string, askId: string, answer: PaBotAskAnswer): Promise<HostAsk | { ask: HostAsk }> {
  return paWrite(`${paBotPath(botId)}/asks/${encodeURIComponent(askId)}/answer`, 'POST', typeof answer === 'string' ? { answer } : answer);
}

/** The bot's instructions, workspace, agent, or icon and colour. */
export function updatePaBot(
  botId: string,
  change: { name: string } | { instructions: string } | { icon: string; color: string } | { workspaceId: string | null } | { agentId: string }
    /** 0.8.6: what Slack shows under its name. The Host only passes it on. */
    | { description: string }
    | { look: { kind: 'letter'; color: string } | { kind: 'image'; color: string; dataUrl: string } },
): Promise<{ bot: BotView }> {
  return paWrite(paBotPath(botId), 'PATCH', change);
}

/** One bot's quick first reply (v0.8.6): its own choice, or `mode: null` for the setting for all. */
export function setPaBotFirstReply(botId: string, front: { mode?: 'off' | 'ack' | null; model?: string; effort?: string; agentId?: string }): Promise<{ bot: BotView }> {
  return paWrite(paBotPath(botId), 'PATCH', { front });
}

/** Whether bots send a quick first reply, for all without a choice of their own (v0.8.6). */
export function savePaQuickReplies(mode: 'off' | 'ack'): Promise<unknown> {
  return paWrite('/api/pa/settings', 'PUT', { pa_front_mode: mode });
}

export function pausePaBot(botId: string, paused: boolean): Promise<{ bot: BotView }> {
  return paWrite(`${paBotPath(botId)}/pause`, 'POST', { paused });
}

/** `slackWarning`: it is deleted here, and Slack refused its part. */
export interface PaBotDeleted { deleted?: boolean; slackAppDeleted?: boolean; slackWarning?: string }

/** `withSlackApp` (0.8.6): its own app in Slack goes, too. */
export function deletePaBot(botId: string, withSlackApp = false): Promise<PaBotDeleted> {
  return paWrite(`${paBotPath(botId)}${withSlackApp ? '?delete_slack_app=true' : ''}`, 'DELETE', {});
}

/** A reaction in a bot's DM (`@gian/shared/bot-channel`, BotChannelApiV1). */
export function setPaBotReaction(botId: string, entryId: string, emoji: string, on: boolean): Promise<unknown> {
  return paWrite(`${paBotPath(botId)}/entries/${encodeURIComponent(entryId)}/reactions/${encodeURIComponent(emoji)}`,
    on ? 'PUT' : 'DELETE', {});
}

// 0.7.4 conversations (@gian/shared conversationRoutes). The channel ID is
// in the path only; the body is the contract params without it.
const paChannelPath = (channelId: string) => `/api/pa/channels/${encodeURIComponent(channelId)}`;

/** `POST /api/pa/channels/:channelId/messages` — an owner post or reply. */
export function sendPaChannelMessage(channelId: string, body: unknown): Promise<unknown> {
  return paWrite(`${paChannelPath(channelId)}/messages`, 'POST', body);
}

/** `POST /api/pa/channels/:channelId/messages/:entryId/retry` — retry a failed DM owner message. */
export function retryPaChannelMessage(channelId: string, entryId: string, body: { clientKey: string }): Promise<unknown> {
  return paWrite(`${paChannelPath(channelId)}/messages/${encodeURIComponent(entryId)}/retry`, 'POST', body);
}

/** `PUT /api/pa/channels/:channelId/reads` — acknowledge a visible read. */
export function markPaChannelRead(channelId: string, body: unknown): Promise<unknown> {
  return paWrite(`${paChannelPath(channelId)}/reads`, 'PUT', body);
}

/** `PUT /api/pa/followed-threads` — follow / unfollow (`{ idempotency_key, params }`). */
export function setPaFollowedThread(envelope: unknown): Promise<unknown> {
  return paWrite('/api/pa/followed-threads', 'PUT', envelope);
}
/** Answers a decision card by its occurrence (`conversationRoutes.answerDecision`). */
export function answerPaDecision(occurrenceId: string, envelope: unknown): Promise<unknown> {
  return paWrite(`/api/pa/decisions/${encodeURIComponent(occurrenceId)}/answer`, 'POST', envelope);
}

/** The commands stand beside the binding here, and in it when a bot's are listed. */
type IssuedBotConnector = { binding: BotConnector; token?: string } & Pick<BotConnector, 'send_command' | 'curl_command'>;

export function createPaBotConnector(
  botId: string, input: { name: string; wake: boolean; description?: string; icon?: string; ttl_seconds?: number; max_events?: number },
): Promise<IssuedBotConnector> {
  return paWrite(`${paBotPath(botId)}/connectors`, 'POST', input);
}

export function updatePaBotConnector(
  botId: string, bindingId: string, change: { name?: string; description?: string; icon?: string; wake?: boolean },
): Promise<{ binding: BotConnector }> {
  return paWrite(`${paBotPath(botId)}/connectors/${encodeURIComponent(bindingId)}`, 'PATCH', change);
}

export function rotatePaBotConnector(botId: string, bindingId: string): Promise<IssuedBotConnector> {
  return paWrite(`${paBotPath(botId)}/connectors/${encodeURIComponent(bindingId)}/rotate`, 'POST', {});
}

export function revokePaBotConnector(botId: string, bindingId: string): Promise<{ revoked?: boolean }> {
  return paWrite(`${paBotPath(botId)}/connectors/${encodeURIComponent(bindingId)}/revoke`, 'POST', {});
}

export function savePaBotMemoryFile(botId: string, path: string, content: string): Promise<{ path: string }> {
  return paWrite(`${paBotPath(botId)}/memory/file`, 'PUT', { path, content });
}

/** One dated statement a bot keeps beside its memory files (v0.8.8). The page calls it a fact. */
export interface MemoryClaim {
  /** Of a forgotten one only this, `status`, `forgotten_at` and `updated_at` say something. */
  id: string;
  subject: string;
  /** `global`, or what it counts for: `project:<name>`, `channel:<id>`, `person:<id>`. */
  scope: string;
  kind: string;
  content: string;
  status: string;
  /** UTC, with nine digits after the second. */
  effective_at: string;
  known_at: string;
  updated_at: string;
  forgotten_at?: string;
  supersedes_claim_id?: string;
  source_msg_id?: string;
  source_session_id?: string;
  source_path?: string;
  /** 0 to 1. */
  confidence: number;
}
export type MemoryClaimStatus = 'active' | 'superseded' | 'forgotten';
export interface MemoryClaimQuery { status: MemoryClaimStatus; q?: string; kind?: string; scope?: string; subject?: string; /** `next_cursor` of the page before, for the same question. */ cursor?: string }
export interface MemoryClaimPage {
  claims: MemoryClaim[];
  /** Of all that match, not only of this page. */
  total: number;
  /** Only while there is another page. */
  next_cursor?: string;
}
export interface MemoryClaimInput {
  subject: string;
  scope: string;
  kind: string;
  content: string;
  /** Left out: now. */
  effective_at?: string;
  /** Takes the place of this one, which has to be active still (else 409). */
  supersedes_claim_id?: string;
}
export interface ForgottenClaims {
  forgotten_claim_ids: string[];
  forgotten_count: number;
  affected_refs: { source_paths: string[]; source_msg_ids: string[]; source_session_ids: string[] };
}

/** So many the Host sends at most in one page. */
export const MEMORY_CLAIMS_MAX = 100;

/** A refused or failed request about facts. `status` 0: the Host was not reached. */
export class MemoryClaimError extends Error {
  constructor(readonly status: number, /** The Host's own words. */ readonly said = '') {
    super(said || `Request failed (${status || 'network'})`);
    this.name = 'MemoryClaimError';
  }
}

async function claimsAnswer<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await hostFetch(path, init).catch((failure: unknown) => {
    throw (failure as { name?: string } | null)?.name === 'AbortError' ? failure : new MemoryClaimError(0);
  });
  const body = await response.json().catch(() => null) as (T & { error?: unknown }) | null;
  if (!response.ok || !body) throw new MemoryClaimError(response.status, typeof body?.error === 'string' ? body.error : '');
  return body;
}
const claimsPath = (botId: string) => `${paBotPath(botId)}/claims`;

/** A page of the facts of one status, newest first; with words, the best match first. */
export async function loadMemoryClaims(botId: string, query: MemoryClaimQuery, signal?: AbortSignal): Promise<MemoryClaimPage> {
  const params = new URLSearchParams({ status: query.status, limit: String(MEMORY_CLAIMS_MAX) });
  for (const key of ['q', 'kind', 'scope', 'subject', 'cursor'] as const) if (query[key]) params.set(key, query[key]);
  return claimsAnswer(`${claimsPath(botId)}?${params}`, signal ? { signal } : {});
}

const claimsPost = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Nothing of the answer is handed on: what ran is remembered as long as the
 *  page is open, and the words of a fact that is forgotten later may not be. */
export async function savePaBotFact(botId: string, fact: MemoryClaimInput): Promise<void> {
  await claimsAnswer<unknown>(claimsPath(botId), claimsPost(fact));
}

/** Forgets it and all its earlier and later versions, and erases their words. */
export function forgetPaBotFact(botId: string, factId: string): Promise<ForgottenClaims> {
  return claimsAnswer(`${claimsPath(botId)}/${encodeURIComponent(factId)}/forget`, claimsPost({}));
}

/** Stops a pre-0.7 assistant job and its Workers. */
export async function cancelPaJobRequest(jobId: string, onlyIfOld = false): Promise<PaJobCancelled> {
  const path = `/api/pa/jobs/${encodeURIComponent(jobId)}/cancel`;
  if (!onlyIfOld) return paWrite(path, 'POST', {});
  const response = await hostFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stale_only: true }) });
  const answer = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  if (response.status === 409 && answer?.code === 'stale_only_conflict') return { stays: true };
  if (!response.ok || !answer) throw new Error(typeof answer?.error === 'string' ? answer.error : `Request failed (${response.status})`);
  return answer as PaJobCancelled;
}
/** `stays`: only with `onlyIfOld` (v0.8.8, needs `paLifecycleV2`), which never
 *  stops a Worker: somebody has worked on it since, so nothing was done. */
export interface PaJobCancelled { stopErrors?: string[]; stays?: boolean }

/** What the Host says about a registered MCP server (docs/connectors-custom-api.md). */
export interface ConnectorHealthApiResponse {
  id: string;
  status: 'healthy' | 'unhealthy' | 'disabled' | 'misconfigured';
  detail: string;
  checked_at: string;
  duration_ms: number;
  /** `command`: only looked up. `mcp`: the server answered. */
  scope?: 'command' | 'mcp';
  reason?: string;
  exit_code?: number;
  http_status?: number;
  /** The file a test starts, and the names of the variables it gets or misses. */
  command?: string;
  env?: string[];
  env_missing?: string[];
}

export interface ConnectorTestApiResponse extends ConnectorHealthApiResponse {
  ok: boolean;
  tools: Array<{ name: string; description: string }>;
}

/** Looks a server up, or asks it over HTTP. Starts nothing. */
export function checkConnectorHealth(connectorId: string): Promise<ConnectorHealthApiResponse> {
  return paWrite(`/api/connectors/${encodeURIComponent(connectorId)}/health`, 'POST', undefined);
}

/** Starts a command once (or asks a server) and lists its tools. */
export function testConnector(connectorId: string): Promise<ConnectorTestApiResponse> {
  return paWrite(`/api/connectors/${encodeURIComponent(connectorId)}/test`, 'POST', undefined);
}

export async function savePaBotMcpOptOuts(botId: string, optOuts: string[]): Promise<void> {
  await paWrite(`${paBotPath(botId)}/mcp-opt-outs`, 'PUT', { optOuts });
}

export interface McpAgentPermission { sourceId: string; agentId: string; enabled: boolean }

/** One server for one agent (v0.8.6). The Host answers with what it saved. */
export async function saveMcpAgentPermission({ sourceId, agentId, enabled }: McpAgentPermission): Promise<McpAgentPermission> {
  const saved = await paWrite<{ enabled: boolean }>('/api/mcp/agent-permissions', 'PUT', { source_id: sourceId, agent_id: agentId, enabled });
  return { sourceId, agentId, enabled: saved.enabled };
}

export class ImRequestError extends Error {
  constructor(readonly status: number, message?: string, /** What the Host said to a conflict (409). */ readonly answer?: unknown) {
    super(message || 'IM request failed (' + status + ')');
  }
}

export async function imRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/im/' + path, {
    method, cache: 'no-store', ...(signal ? { signal } : {}),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new ImRequestError(response.status, undefined, response.status === 409 ? await response.json().catch(() => null) : undefined);
  return response.json();
}

export async function hostFetch(path: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init });
}

// ── Delegation (v0.8.8): how the bots pick an agent ─────────────────────
// Only on a Host with `features.routingProfiles`.

/** One agent's profile, with the defaults where nothing is saved. */
export interface RoutingProfile {
  agentId: string;
  planLabel: string;
  poolWeight: number;
  pacingMode: string;
  specialties: string[];
  /** Empty: all of them. */
  allowedDifficulties: string[];
  /** Empty: no limit. */
  maxEffort: string;
  paDelegationEnabled: boolean;
  exclusionReason: string;
  /** 0 to 1; 0 is off. */
  lowWaterRatio: number;
  /** UTC without a zone; empty for an agent on defaults. */
  updatedAt: string;
}
/** What a save sends, always all of it: a field that is left out goes back to its default. */
export type RoutingProfileFields = Omit<RoutingProfile, 'agentId' | 'updatedAt'>;

/** One agent in the Host's order for a task: those that may have it, then the excluded ones. */
export interface RouteCandidate {
  agentId: string;
  agentName: string;
  model: string;
  effort: string;
  recommendedEffort: string;
  recommended: boolean;
  excluded: boolean;
  excludedReason: string;
  warnings: string[];
  reasons: string[];
  profile: RoutingProfile;
  quota: { state: string; remainingRatio: number | null };
}

/** A refused or failed request. `status` 0: the Host was not reached. */
export class RoutingRequestError extends Error {
  constructor(readonly status: number, /** The Host's own words. */ readonly said = '') {
    super(said || `Request failed (${status || 'network'})`);
    this.name = 'RoutingRequestError';
  }
}

async function routingAnswer<T>(request: Promise<Response>): Promise<T> {
  const response = await request.catch((failure: unknown) => {
    throw (failure as { name?: string } | null)?.name === 'AbortError' ? failure : new RoutingRequestError(0);
  });
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => null) as (T & { error?: unknown }) | null;
  if (!response.ok || !body) throw new RoutingRequestError(response.status, typeof body?.error === 'string' ? body.error : '');
  return body;
}

export const loadRoutingAvailability = (): Promise<boolean> => hostHasFeature('routingProfiles');

const routingProfilePath = (agentId: string) => `/api/pa/routing-profiles/${encodeURIComponent(agentId)}`;

/** Every agent, in the Host's order, also those that are off. */
export async function loadRoutingProfiles(): Promise<RoutingProfile[]> {
  return (await routingAnswer<{ profiles: RoutingProfile[] }>(hostFetch('/api/pa/routing-profiles'))).profiles;
}

export async function saveRoutingProfile(agentId: string, fields: RoutingProfileFields): Promise<RoutingProfile> {
  const body = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) };
  return (await routingAnswer<{ profile: RoutingProfile }>(hostFetch(routingProfilePath(agentId), body))).profile;
}

/** Back to the defaults, also when nothing was saved. */
export function resetRoutingProfile(agentId: string): Promise<void> {
  return routingAnswer(hostFetch(routingProfilePath(agentId), { method: 'DELETE' }));
}

/** Who would get a task now. It starts nothing. */
export async function loadRoutes(difficulty: string, tags: readonly string[], signal?: AbortSignal): Promise<RouteCandidate[]> {
  const query = new URLSearchParams({ difficulty, ...(tags.length > 0 && { tags: tags.join(',') }) });
  return (await routingAnswer<{ candidates: RouteCandidate[] }>(hostFetch(`/api/pa/routes?${query}`, signal ? { signal } : {}))).candidates;
}

// ── Slack Bridge (v0.8.2, extended in v0.8.3) ───────────────────────────
// WS-3d (docs/releases/0.8.2/design/slack-bridge.md §10) and 0.8.3 WS-4.
// The Local Direct-to-Slack Bridge routes, `/api/slack-bridge/*`, plus its
// capability flag on `/api/capabilities`. Contract: 0.8.3
// `docs/releases/0.8.3/slack-bridge-contract.md` on
// `feat/0.8.3-slack-channel-backbone` @ c273598e (channel discovery, sync,
// the owner token, the app management token pair and the manifest API). It
// supersedes the 0.8.2 contract for the channel boundary, Messages mode and
// the credential indicators; verification, binding and socket fields still
// follow `docs/releases/0.8.2/local-slack-bridge-contract.md`.
// Secrets: token fields are write-only. They only ever travel in a request
// body built here; they are never logged, echoed into an error or returned
// (the Host answers presence flags such as `hasUserToken`, and masked bot
// values such as `xoxb-...1234`). Empty bot token fields are dropped before
// sending, so an empty field keeps the saved token. The app-socket event and
// connection states live in the shared wire contract.

export type SlackBridgeSecretBackend = 'keychain' | 'host_file_aead' | 'vault' | (string & {});

export interface SlackBridgeBot {
  botId: string;
  memberId?: string;
  displayName?: string;
  handle?: string;
  configured: boolean;
  slackAppId?: string;
  slackBotUserId?: string;
  slackBotId?: string;
  dmChannelId?: string;
  dmError?: string;
  dmErrorCode?: string;
  gianConvId?: string;
  botTokenSet: boolean;
  botTokenMasked?: string;
  appTokenSet: boolean;
  appTokenMasked?: string;
  connectionState: SlackConnectionState;
  lastError?: string;
  errorCode?: string;
  connectedAt?: string;
}

/** The app of the whole workspace ("primary"). 0.8.3: the owner token is reported by
 *  `SlackBridgeStatus.hasUserToken`, never by `userTokenSet`/`userTokenMasked`
 *  (older Hosts may still send them; the web ignores them). */
export interface SlackBridgePrimaryApp {
  configured: boolean;
  botTokenSet: boolean;
  botTokenMasked?: string;
  appTokenSet: boolean;
  appTokenMasked?: string;
  /** @deprecated 0.8.3: read `SlackBridgeStatus.hasUserToken`. */
  userTokenSet?: boolean;
  /** @deprecated 0.8.3: never shown. */
  userTokenMasked?: string;
  connectionState: SlackConnectionState;
  lastError?: string;
  errorCode?: string;
  connectedAt?: string;
}

export interface SlackBridgeChannelMapping {
  gianConvId: string;
  slackChannelId: string;
  /** Optional on the wire (Q-SB15); the UI falls back to `gianConvId`. */
  name?: string;
  kind?: string;
}

export interface SlackBridgeLocalChannel {
  gianConvId: string;
  name?: string;
  kind?: string;
}

/** Messages of one conversation that never reached Slack. No text. */
export interface SlackBridgeUndelivered {
  gianConvId: string;
  name?: string;
  kind?: string;
  /** The conversation no longer exists, so there is nothing to open. */
  deleted?: boolean;
  /** When the last one was given up (UTC). */
  at: string;
  reason: string;
  count: number;
}

/** `diff` missing: it has not been compared yet. */
export interface SlackPrimaryAudit {
  /** From the app-level token, or from the last check. */
  appId?: string;
  /** `configurationToken`, `refreshToken`, `primaryAppToken`, `primaryBotToken`, `primaryUserToken`. */
  missingCredentials: string[];
  upgradeNeeded: boolean;
  diff?: SlackAppDiff;
  errorCode?: string;
  /** An update waits for the app to be installed again: the Host remembers it
   *  until the tokens have what it added. Missing also when it is over. */
  reinstallPending?: boolean;
}

/** `target`: a conversation or a bot of Gian, or a Slack channel. */
export interface SlackManagementWarning {
  operation: string;
  target: string;
  code: string;
  at: string;
}

export interface SlackBridgeStatus {
  enabled: boolean;
  running: boolean;
  ownerSlackUserId: string;
  thinkingEmoji: string;
  doneEmoji: string;
  autoChannels: boolean;
  secretBackend: SlackBridgeSecretBackend;
  /** 0.8.3: a channel discovery pass is running (`POST /sync` or the timer). */
  syncing?: boolean;
  /** 0.8.3: the most recent completed pass (UTC, process-local). */
  lastSyncAt?: string;
  /** 0.8.3: the last pass was partial or failed (channels that synced stay). */
  syncErrorCode?: string;
  /** 0.8.4: conversations with messages that never reached Slack, newest
   *  first. An older Host reports only `syncErrorCode` for them. */
  undeliveredReplies?: SlackBridgeUndelivered[];
  /** 0.8.4: how many more conversations have such messages. */
  undeliveredMore?: number;
  /** 0.8.3: an owner `xoxp-` token is stored (never its value). */
  hasUserToken?: boolean;
  /** 0.8.3: the app management configuration token is stored. */
  hasConfigurationToken?: boolean;
  /** 0.8.3: the app management refresh token is stored. */
  hasRefreshToken?: boolean;
  /** 0.8.6: how Gian's own app in Slack is against what Gian needs. A Host
   *  that keeps Slack and Gian the same always sends it, an older one never. */
  primaryManifestAudit?: SlackPrimaryAudit;
  /** 0.8.6: the last change that didn't reach Slack; gone when it does. */
  managementWarning?: SlackManagementWarning;
  /** All of them, the newest first; an earlier Host only has the last one. */
  managementWarnings?: SlackManagementWarning[];
  primaryApp: SlackBridgePrimaryApp;
  bots: SlackBridgeBot[];
  localChannelMappings: SlackBridgeChannelMapping[];
  unmappedLocalChannels: SlackBridgeLocalChannel[];
}

export interface SlackBridgeStepResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
  errorCode?: string;
}

/** `POST /bots/{botId}/test` and the `verification` of `PUT /bots/{botId}`. */
export interface SlackBridgeVerification {
  ok: boolean;
  botId?: string;
  team?: string;
  teamId?: string;
  botUser?: string;
  slackBotUserId?: string;
  slackBotId?: string;
  dmChannelId?: string;
  authTest: SlackBridgeStepResult;
  socketMode: SlackBridgeStepResult;
  dmOpen: SlackBridgeStepResult;
}

export interface SlackBridgePrimaryTestResult {
  ok: boolean;
  team?: string;
  teamId?: string;
  botUser?: string;
  slackBotUserId?: string;
  slackBotId?: string;
  userDisplay?: string;
  userId?: string;
  authTest: SlackBridgeStepResult;
  socketMode: SlackBridgeStepResult;
  userAuth: SlackBridgeStepResult;
}

export interface SlackBridgeManifest {
  botId: string;
  botName?: string;
  botHandle?: string;
  manifest?: unknown;
  manifestJson: string;
}

export type SlackBridgeUnavailableReason = 'im_unavailable' | 'unsupported';

export interface SlackBridgeAvailability {
  available: boolean;
  reason?: SlackBridgeUnavailableReason | (string & {});
}

/** `PUT /config`, a partial update. Omitted fields keep their value; `""` on
 *  a token removes it. `channelMap` is omitted unless the whole non-DM map
 *  (discoveries included) is being replaced. The owner token is `userToken`;
 *  the legacy alias `primaryUserToken` is never sent. */
export interface SlackBridgeConfigPatch {
  enabled?: boolean;
  ownerSlackUserId?: string;
  /** 0.8.3: the optional owner `xoxp-` token; `""` clears it. */
  userToken?: string;
  primaryBotToken?: string;
  primaryAppToken?: string;
  thinkingEmoji?: string;
  doneEmoji?: string;
  autoChannels?: boolean;
  channelMap?: Record<string, string>;
}

/** `PUT /bots/{botId}`. An empty or missing token keeps the saved one. */
export interface SlackBridgeBotUpsert {
  slackAppId?: string;
  botToken?: string;
  appToken?: string;
  verify?: boolean;
}

export interface SlackBridgeBotUpsertResult {
  bot: SlackBridgeBot;
  verification?: SlackBridgeVerification;
}

export interface SlackBridgeBotTestBody {
  botToken?: string;
  appToken?: string;
  ownerSlackUserId?: string;
}

export interface SlackBridgePrimaryTestBody {
  botToken?: string;
  appToken?: string;
  userToken?: string;
}

/**
 * A failed Slack Bridge request: `status` 0 means Gian was not reached.
 * `error` is the Host's own (already scrubbed) text, never a request value.
 */
export class SlackBridgeRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly error: string;
  readonly verification?: SlackBridgeVerification;
  /** 0.8.3: the Slack detail code of a 502 `SLACK_API_ERROR` (or any error). */
  readonly errorCode?: string;
  constructor(status: number, code: string, error: string, verification?: SlackBridgeVerification, errorCode?: string) {
    super(error || `Slack Bridge request failed (${status || 'network'})`);
    this.name = 'SlackBridgeRequestError';
    this.status = status;
    this.code = code;
    this.error = error;
    if (verification) this.verification = verification;
    if (errorCode) this.errorCode = errorCode;
  }
}

/** `POST /apps/create` and `POST /apps/update` (0.8.3). Opening either URL
 *  is not verification: the bot is bound and checked with `PUT /bots/{id}`. */
export interface SlackBridgeAppResult {
  ok: boolean;
  appId: string;
  /** `install_required` after create/update, `updated` when nothing is left to
   *  do in Slack, `deleted` after delete. */
  status: 'install_required' | 'deleted' | (string & {});
  installUrl?: string;
  appTokenUrl?: string;
  /** Where the app is installed and its bot token is; newer Hosts only. */
  oauthUrl?: string;
  /** For the app of the whole workspace: this Host remembers by itself whether
   *  it has to be installed again. An earlier one doesn't say. */
  reinstallPending?: boolean;
}

/** `PUT /apps/tokens`: both fields, always (two empty strings clear). */
export interface SlackBridgeAppTokens {
  configurationToken: string;
  refreshToken: string;
}

const SLACK_BRIDGE_JSON = { 'content-type': 'application/json' } as const;
const slackBridgePath = (path: string) => `/api/slack-bridge/${path}`;

/** Runs one request and parses the JSON answer or the Host's error shape. */
async function slackBridgeJson<T>(send: () => Promise<Response>): Promise<T> {
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') throw error;
    throw new SlackBridgeRequestError(0, 'NETWORK', '');
  }
  let body: unknown = null;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) {
    const fields = (body && typeof body === 'object' ? body : {}) as { code?: unknown; error?: unknown; verification?: unknown; errorCode?: unknown };
    throw new SlackBridgeRequestError(
      response.status,
      typeof fields.code === 'string' ? fields.code : `HTTP_${response.status}`,
      typeof fields.error === 'string' ? fields.error : '',
      fields.verification && typeof fields.verification === 'object' ? fields.verification as SlackBridgeVerification : undefined,
      typeof fields.errorCode === 'string' ? fields.errorCode : undefined,
    );
  }
  return body as T;
}

/**
 * The `PUT /config` body: only the fields the caller set. `channelMap` goes
 * only when given (it replaces the whole non-DM map), and the legacy owner
 * token alias never goes, so `userToken` and `primaryUserToken` are never
 * sent together.
 */
export function configPatchBody(patch: SlackBridgeConfigPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || key === 'primaryUserToken') continue;
    if (key === 'channelMap' && (value === null || typeof value !== 'object')) continue;
    out[key] = value;
  }
  return out;
}

/** Drops empty token fields (an empty field keeps the saved token). */
function withoutEmptyTokens<T extends object>(body: T, keys: readonly string[]): T {
  const out = { ...body } as Record<string, unknown>;
  for (const key of keys) if (out[key] === undefined || out[key] === '') delete out[key];
  return out as T;
}

/** The gate is `features.slackBridge` on `GET /api/capabilities` (0.8.3
 *  contract): absent or false hides every Slack Bridge control. The reason
 *  comes from `features.slackBridgeStatus.reason` when the Host sends one; a
 *  Host without the route (404, an older Host) reads as `unsupported`. */
export async function loadSlackBridgeAvailability(signal?: AbortSignal): Promise<SlackBridgeAvailability> {
  const answer = await askCapabilities(signal).catch((error: unknown) => {
    if ((error as { name?: string })?.name === 'AbortError') throw error;
    throw new SlackBridgeRequestError(0, 'NETWORK', '');
  });
  if (answer.status === 404) return { available: false, reason: 'unsupported' };
  if (!answer.ok) throw new SlackBridgeRequestError(answer.status, `HTTP_${answer.status}`, '');
  const features = answer.features as { slackBridge?: unknown; slackBridgeStatus?: { available?: unknown; reason?: unknown } } | undefined;
  if (features?.slackBridge === true) return { available: true };
  const reason = features?.slackBridgeStatus?.reason;
  return { available: false, reason: typeof reason === 'string' && reason ? reason : 'unsupported' };
}

/** `GET /api/slack-bridge/status`; a 404 (the bridge went away) reads as unavailable. */
export async function loadSlackBridgeStatus(signal?: AbortSignal): Promise<SlackBridgeStatus | { unavailable: true }> {
  try {
    return await slackBridgeJson<SlackBridgeStatus>(() => fetch(slackBridgePath('status'), {
      cache: 'no-store', credentials: 'same-origin', ...(signal ? { signal } : {}),
    }));
  } catch (error) {
    if (error instanceof SlackBridgeRequestError && error.status === 404) return { unavailable: true };
    throw error;
  }
}

export async function loadSlackBridgeManifest(botId: string): Promise<SlackBridgeManifest> {
  return slackBridgeJson<SlackBridgeManifest>(() => fetch(slackBridgePath(`manifest/${encodeURIComponent(botId)}`), {
    cache: 'no-store', credentials: 'same-origin',
  }));
}

export async function loadSlackBridgePrimaryManifest(): Promise<SlackBridgeManifest> {
  return slackBridgeJson<SlackBridgeManifest>(() => fetch(slackBridgePath('manifest/primary'), {
    cache: 'no-store', credentials: 'same-origin',
  }));
}

export async function updateSlackBridgeConfig(patch: SlackBridgeConfigPatch): Promise<SlackBridgeStatus> {
  const body = JSON.stringify(configPatchBody(patch));
  return slackBridgeJson<SlackBridgeStatus>(() => fetch(slackBridgePath('config'), {
    method: 'PUT', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

export async function upsertSlackBridgeBot(botId: string, upsert: SlackBridgeBotUpsert): Promise<SlackBridgeBotUpsertResult> {
  const body = JSON.stringify(withoutEmptyTokens(upsert, ['botToken', 'appToken', 'slackAppId']));
  return slackBridgeJson<SlackBridgeBotUpsertResult>(() => fetch(slackBridgePath(`bots/${encodeURIComponent(botId)}`), {
    method: 'PUT', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

/** Forgets a bot's tokens here. `withApp` (0.8.6) deletes its app in Slack
 *  first; an older Host would only forget the tokens, so it is never asked. */
export async function deleteSlackBridgeBot(botId: string, withApp = false): Promise<{ ok: boolean; botId?: string }> {
  return slackBridgeJson<{ ok: boolean; botId?: string }>(() => fetch(slackBridgePath(`bots/${encodeURIComponent(botId)}${withApp ? '?delete_slack_app=true' : ''}`), {
    method: 'DELETE', cache: 'no-store', credentials: 'same-origin',
  }));
}

export async function testSlackBridgeBot(botId: string, test: SlackBridgeBotTestBody = {}): Promise<SlackBridgeVerification> {
  const body = JSON.stringify(withoutEmptyTokens(test, ['botToken', 'appToken', 'ownerSlackUserId']));
  return slackBridgeJson<SlackBridgeVerification>(() => fetch(slackBridgePath(`bots/${encodeURIComponent(botId)}/test`), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

export async function testSlackBridgePrimary(test: SlackBridgePrimaryTestBody = {}): Promise<SlackBridgePrimaryTestResult> {
  const body = JSON.stringify(withoutEmptyTokens(test, ['botToken', 'appToken', 'userToken']));
  return slackBridgeJson<SlackBridgePrimaryTestResult>(() => fetch(slackBridgePath('primary/test'), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

export async function deleteSlackBridgeChannel(gianConvId: string): Promise<{ ok: boolean; gianConvId?: string }> {
  return slackBridgeJson<{ ok: boolean; gianConvId?: string }>(() => fetch(slackBridgePath(`channels/${encodeURIComponent(gianConvId)}`), {
    method: 'DELETE', cache: 'no-store', credentials: 'same-origin',
  }));
}
/** `POST /sync` (0.8.3): asks for a channel discovery pass; 202 `{queued}`.
 *  Passes coalesce; watch `syncing`, `lastSyncAt` and `syncErrorCode`. A
 *  stopped bridge answers 409 `BRIDGE_STOPPED`. */
export async function syncSlackBridge(): Promise<{ queued: boolean }> {
  return slackBridgeJson<{ queued: boolean }>(() => fetch(slackBridgePath('sync'), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin',
  }));
}

/** `PUT /apps/tokens` (0.8.3): the app management pair, both fields always;
 *  two empty strings clear it. Returns the status (presence flags only). */
export async function saveSlackBridgeAppTokens(tokens: SlackBridgeAppTokens): Promise<SlackBridgeStatus> {
  const body = JSON.stringify({ configurationToken: tokens.configurationToken, refreshToken: tokens.refreshToken });
  return slackBridgeJson<SlackBridgeStatus>(() => fetch(slackBridgePath('apps/tokens'), {
    method: 'PUT', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

/** `POST /apps/create` (0.8.3): a new Slack app from the bot's Messages
 *  manifest. It does not install, bind or start the app. */
export async function createSlackBridgeApp(botId: string): Promise<SlackBridgeAppResult> {
  const body = JSON.stringify({ botId });
  return slackBridgeJson<SlackBridgeAppResult>(() => fetch(slackBridgePath('apps/create'), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

/** `POST /apps/update` (0.8.3): REPLACES the app's manifest in Slack with
 *  the bot's generated one, custom features included. */
export async function updateSlackBridgeApp(botId: string, appId: string): Promise<SlackBridgeAppResult> {
  const body = JSON.stringify({ botId, appId });
  return slackBridgeJson<SlackBridgeAppResult>(() => fetch(slackBridgePath('apps/update'), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

/** `POST /apps/delete` (0.8.3): deletes the Slack app itself, never the
 *  local binding. `confirmAppId` is what the owner typed; the Host refuses
 *  (400) unless it equals `appId`. Never used for a local disconnect. */
export async function deleteSlackBridgeApp(appId: string, confirmAppId: string): Promise<SlackBridgeAppResult> {
  const body = JSON.stringify({ appId, confirmAppId });
  return slackBridgeJson<SlackBridgeAppResult>(() => fetch(slackBridgePath('apps/delete'), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

// Onboarding (v0.8.5). A Host that has it answers `GET /config-token/status`.

/** What is known of the app configuration tokens, never their values. In unix
 *  seconds; 0 when it isn't known, or never happened. */
export interface SlackConfigTokenStatus {
  configured: boolean;
  expires_at: number;
  last_rotated_at: number;
  team_id?: string;
}

/** What an app in Slack lacks against what Gian needs of it. */
export interface SlackAppDiff {
  missing_scopes: string[];
  /** What a person has to allow; newer Hosts only. */
  missing_user_scopes?: string[];
  missing_events: string[];
  socket_mode_enabled: boolean;
  messages_tab_enabled: boolean;
  messages_tab_read_only_enabled: boolean;
  needs_update: boolean;
}

/** `ok` only when the live connection is up and every channel is bound. */
export interface SlackBotReport {
  ok: boolean;
  bot_user_id: string;
  team_id: string;
  socket_mode_connected: boolean;
  bound_channels: string[];
}

/** null: this Host has no onboarding. */
export async function loadSlackConfigToken(): Promise<SlackConfigTokenStatus | null> {
  try {
    const body = await slackBridgeJson<Partial<SlackConfigTokenStatus> | null>(() => fetch(slackBridgePath('config-token/status'), { cache: 'no-store', credentials: 'same-origin' }));
    return typeof body?.configured === 'boolean' ? { expires_at: 0, last_rotated_at: 0, ...body, configured: body.configured } : null;
  } catch (error) {
    if (error instanceof SlackBridgeRequestError && error.status === 404) return null;
    throw error;
  }
}

export async function saveSlackConfigToken(tokens: SlackBridgeAppTokens): Promise<SlackConfigTokenStatus> {
  const body = JSON.stringify({ access_token: tokens.configurationToken, refresh_token: tokens.refreshToken });
  return slackBridgeJson<SlackConfigTokenStatus>(() => fetch(slackBridgePath('config-token'), {
    method: 'PUT', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

export async function clearSlackConfigToken(): Promise<SlackConfigTokenStatus> {
  return slackBridgeJson<SlackConfigTokenStatus>(() => fetch(slackBridgePath('config-token'), { method: 'DELETE', cache: 'no-store', credentials: 'same-origin' }));
}

/** Asks Slack for a new pair in place of the saved one. */
export async function rotateSlackConfigToken(): Promise<SlackConfigTokenStatus> {
  return slackBridgeJson<SlackConfigTokenStatus>(() => fetch(slackBridgePath('config-token/rotate'), { method: 'POST', cache: 'no-store', credentials: 'same-origin' }));
}

/** What a check found, and the app's pages in Slack. */
export interface SlackAppCheck {
  diff: SlackAppDiff;
  oauth_url?: string;
  general_url?: string;
  /** Its settings may be right, and it still has to be installed again. */
  reinstall_pending?: boolean;
}

/** Compares the app in Slack with what Gian needs. It changes nothing.
 *  `botId` is `primary` for the app of the whole workspace (0.8.6). */
export async function auditSlackBridgeApp(botId: string, appId: string): Promise<SlackAppCheck> {
  const body = JSON.stringify({ botId, appId });
  return slackBridgeJson<SlackAppCheck>(() => fetch(slackBridgePath('apps/audit'), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}

/** What a bot is told to connect itself: words to paste, with no secret in them.
 *  With `appId` it goes on with that app instead of creating one. */
export async function loadSlackOnboardingPrompt(botId: string, appId?: string): Promise<string> {
  const query = new URLSearchParams({ bot_id: botId, ...(appId ? { app_id: appId } : {}) });
  return (await slackBridgeJson<{ prompt: string }>(() => fetch(slackBridgePath(`onboarding/prompt?${query}`), { cache: 'no-store', credentials: 'same-origin' }))).prompt;
}

/** Checks a bot with the tokens that are saved for it: that they are this
 *  app's, and that its live connection is up. `enable`: turn the bridge on. */
export async function finishSlackBridgeBot(botId: string, appId: string, enable: boolean): Promise<SlackBotReport> {
  const body = JSON.stringify({ bot_id: botId, app_id: appId, ...(enable ? { enable_bridge: true } : {}) });
  return slackBridgeJson<SlackBotReport>(() => fetch(slackBridgePath('onboarding/configure'), {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: SLACK_BRIDGE_JSON, body,
  }));
}
// ── end Slack Bridge (v0.8.2 / v0.8.3) ──────────────────────────────────
