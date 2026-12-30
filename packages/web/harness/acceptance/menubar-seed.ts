/**
 * Menubar seeds (0.8.3 WS-3) for harness/menubar.html: `&menubar=<seed>`.
 * Each seed is a fake window.gianMenubar with fictional data only. Every
 * seed also answers the v1 bridge (getSnapshot with fictional pending Todo
 * rows), so a pre-0.8.3 checkout shows its own "before" panel from the same
 * numbers; the v1 Todo fields are ignored by the 0.8.3 panel.
 *
 *   normal        three agents, cache reads reported, Official Quota fresh
 *   mixed         seven agents from mixed providers: null cache detail, a
 *                 third-party plugin (monogram), an unknown agent; a
 *                 Rolling 7-day range, so Today shows beside it
 *   quota-states  fresh, stale (timed out), stale (expired ready data),
 *                 unknown (not checked, sign-in required) and error rows
 *   refresh       a refresh in flight (the scene clicks Refresh on ChatGPT;
 *                 the bridge never answers) and a Host-side check in progress
 *   v1            a pre-0.8.3 bridge without getSnapshotV2: v1 totals mapped
 *                 into the same view, Official Quota read-only
 *   empty         (WS-3b) no token usage in any range; one fresh account
 *   live          (WS-3b) the shape of the owner's live panel, fictional
 *                 labels: no token usage, an agent with four windows incl.
 *                 Monthly, an agent with four long window labels that differ
 *                 only at the end, a single-window agent, and two accounts
 *                 with no quota data (sign-in required, not supported)
 *   near-limit    (WS-3b) windows at 82%, 96% and 100% for the warning
 *                 palette, stale data, an error with and without data
 *   resets        (0.8.5) everything that can stand beside a bar: a time of
 *                 every length, none, "Resetting", and a limit without a number
 *
 * Times derive from the page clock (the harness fixes it), so labels are
 * stable. Bucket tokens are total tokens, as in the contract.
 */
import type {
  GianMenubarBridge,
  MenubarChange,
  MenubarPreferences,
  MenubarSnapshot,
  MenubarTodo,
  OfficialQuotaAccount,
  OfficialQuotaSnapshot,
  UsageBucket,
  UsageSelection,
  UsageSummary,
} from '@gian/shared';
import { getSkinEntry, type MenubarAppearance, type MenubarTheme, type SkinId } from '@gian/shared';
import type { ActiveGroup, MenubarBridgeV2, MenubarSnapshotV2, UsageSummaryV2 } from '../../src/menubar/v2-types.js';
import { nineQuota } from './nine-seed.js';

export const MENUBAR_SEEDS = ['normal', 'mixed', 'quota-states', 'refresh', 'v1', 'empty', 'live', 'near-limit', 'resets', 'nine'] as const;
export type MenubarSeedName = (typeof MENUBAR_SEEDS)[number];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

interface AgentUsage {
  id: string | null;
  label: string;
  pluginId: string | null;
  total: number;
  cacheRead: number | null;
}

interface Seed {
  selection: UsageSelection;
  v2: boolean;
  today: AgentUsage[];
  range: AgentUsage[];
  quota: (now: number) => OfficialQuotaAccount[];
  /** refreshQuota never settles (a refresh in flight). */
  hangRefresh?: boolean;
}

// ---------- usage ----------

function rangeBounds(selection: UsageSelection, now: number): { from: number; step: number } {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (selection.mode === 'rolling') {
    const span = { day: DAY, week: 7 * DAY, month: 30 * DAY }[selection.period];
    return { from: now - span, step: selection.period === 'day' ? HOUR : DAY };
  }
  if (selection.period === 'day') return { from: midnight.getTime(), step: HOUR };
  if (selection.period === 'week') {
    const monday = new Date(midnight);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    return { from: monday.getTime(), step: DAY };
  }
  const first = new Date(midnight);
  first.setDate(1);
  return { from: first.getTime(), step: DAY };
}

/** Buckets that sum exactly to `total`, shaped like a working day. */
function buckets(selection: UsageSelection, now: number, total: number): UsageBucket[] {
  const { from, step } = rangeBounds(selection, now);
  const out: UsageBucket[] = [];
  for (let start = from; start < now; start += step) out.push({ from: start, to: Math.min(start + step, now), tokens: 0, coverage: 'complete' });
  const weights = out.map((bucket, index) => {
    const hour = new Date(bucket.from).getHours();
    const daytime = step === HOUR ? (hour >= 8 && hour <= 20 ? 3 + (hour % 5) : 0.3) : 2 + ((index * 7) % 5);
    return daytime;
  });
  const sum = weights.reduce((acc, weight) => acc + weight, 0) || 1;
  let assigned = 0;
  out.forEach((bucket, index) => {
    const tokens = index === out.length - 1 ? total - assigned : Math.floor((total * weights[index]) / sum);
    bucket.tokens = tokens;
    assigned += tokens;
  });
  return out;
}

function group(agent: AgentUsage): ActiveGroup {
  return {
    id: agent.id,
    label: agent.label,
    pluginId: agent.pluginId,
    totalTokens: agent.total,
    activeTokens: Math.max(0, agent.total - (agent.cacheRead ?? 0)),
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: agent.cacheRead,
    cacheWriteTokens: null,
    reasoningTokens: null,
  };
}

function summary(selection: UsageSelection, agents: AgentUsage[], now: number): UsageSummaryV2 {
  const totalTokens = agents.reduce((acc, agent) => acc + agent.total, 0);
  const reported = agents.filter(agent => agent.cacheRead !== null);
  // Sums include only the reported parts; null when no agent reported it.
  const cacheReadTokens = reported.length ? reported.reduce((acc, agent) => acc + (agent.cacheRead ?? 0), 0) : null;
  const { from } = rangeBounds(selection, now);
  const byAgent = agents.map(group);
  return {
    selection,
    from,
    to: now,
    timezone: 'UTC',
    asOf: now,
    trackingStartedAt: from - 30 * DAY,
    generation: 3,
    revision: 41,
    coverage: 'complete',
    totalTokens,
    activeTokens: Math.max(0, totalTokens - (cacheReadTokens ?? 0)),
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens,
    cacheWriteTokens: null,
    reasoningTokens: null,
    byProvider: [],
    byAgent,
    byModel: [],
    buckets: buckets(selection, now, totalTokens),
  };
}

function scale(agents: AgentUsage[], factor: number): AgentUsage[] {
  return agents.map(agent => ({
    ...agent,
    total: Math.round(agent.total * factor),
    cacheRead: agent.cacheRead === null ? null : Math.round(agent.cacheRead * factor),
  }));
}

function toV1Summary(value: UsageSummaryV2): UsageSummary {
  const strip = ({ activeTokens: _active, ...rest }: ActiveGroup) => rest;
  const { activeTokens: _active, byProvider: _providers, byAgent, byModel, ...rest } = value;
  return { ...rest, byAgent: byAgent.map(strip), byModel: byModel.map(strip) };
}

// ---------- quota ----------

function account(now: number, overrides: Partial<OfficialQuotaAccount> & Pick<OfficialQuotaAccount, 'accountKey' | 'agentIds' | 'pluginId' | 'label'>): OfficialQuotaAccount {
  return {
    eligibility: 'eligible',
    status: 'ready',
    fetchedAt: now - 3 * MIN,
    freshness: 'fresh',
    error: null,
    windows: [],
    balances: [],
    ...overrides,
  };
}

const chatgpt = (now: number, extra: Partial<OfficialQuotaAccount> = {}) => account(now, {
  accountKey: 'acct-chatgpt', agentIds: ['ag-codex'], pluginId: 'codex', label: 'ChatGPT Plus',
  windows: [
    { id: '5h', label: '5h', usedRatio: 0.22, resetAt: now + 2 * HOUR + 15 * MIN, windowDurationMinutes: 300 },
    { id: 'weekly', label: 'Weekly', usedRatio: 0.59, resetAt: now + 3 * DAY + 4 * HOUR, windowDurationMinutes: 10_080 },
  ],
  ...extra,
});

const claude = (now: number, extra: Partial<OfficialQuotaAccount> = {}) => account(now, {
  accountKey: 'acct-claude', agentIds: ['ag-claude'], pluginId: 'claude', label: 'Claude Max',
  fetchedAt: now - 6 * MIN,
  windows: [
    { id: '5h', label: '5h', usedRatio: 0.64, resetAt: now + 47 * MIN, windowDurationMinutes: 300 },
    { id: 'weekly', label: 'Weekly', usedRatio: 0.31, resetAt: now + 5 * DAY, windowDurationMinutes: 10_080 },
    { id: 'weekly-opus', label: 'Weekly Opus', usedRatio: 0.82, resetAt: now + 5 * DAY, windowDurationMinutes: 10_080 },
  ],
  ...extra,
});

const kimi = (now: number, extra: Partial<OfficialQuotaAccount> = {}) => account(now, {
  accountKey: 'acct-kimi', agentIds: ['ag-kimi'], pluginId: 'kimi', label: 'Kimi',
  fetchedAt: now - 1 * MIN,
  balances: [{ currency: 'CNY', total: '86.20', granted: '20.00', toppedUp: '66.20' }],
  ...extra,
});

/* WS-3b: the live panel's shapes with fictional labels. */
const kimiCode = (now: number, extra: Partial<OfficialQuotaAccount> = {}) => account(now, {
  accountKey: 'acct-kimi-code', agentIds: ['ag-kimi'], pluginId: 'kimi', label: 'Kimi Code',
  fetchedAt: now - 20 * 1000,
  windows: [
    { id: '5h', label: '5h', usedRatio: 0.09, resetAt: now + HOUR + 21 * MIN, windowDurationMinutes: 300 },
    { id: 'weekly', label: 'Weekly', usedRatio: 0.03, resetAt: now + 2 * DAY + 3 * HOUR, windowDurationMinutes: 10_080 },
    { id: 'monthly', label: 'Monthly', usedRatio: 0.46, resetAt: now + 8 * DAY + 3 * HOUR, windowDurationMinutes: 43_200 },
    { id: 'monthly-code', label: 'Monthly Code', usedRatio: 0.36, resetAt: now + 8 * DAY + 3 * HOUR, windowDurationMinutes: 43_200 },
  ],
  ...extra,
});

/** Four long labels that differ only at the end (the live truncation case). */
const antigravity = (now: number, extra: Partial<OfficialQuotaAccount> = {}) => account(now, {
  accountKey: 'acct-agy-cli', agentIds: ['ag-agy'], pluginId: 'io.gian.antigravity', label: 'Antigravity', source: 'cli',
  fetchedAt: now - MIN - 10 * 1000,
  windows: [
    { id: 'gemini-5h', label: 'Gemini Models 5h', usedRatio: 0.03, resetAt: now + 2 * HOUR + 43 * MIN, windowDurationMinutes: 300 },
    { id: 'claude-gpt-5h', label: 'Claude and GPT Models 5h', usedRatio: 0, resetAt: null, windowDurationMinutes: 300 },
    { id: 'gemini-weekly', label: 'Gemini Models Weekly', usedRatio: 0.44, resetAt: now + DAY + 8 * HOUR, windowDurationMinutes: 10_080 },
    { id: 'claude-gpt-weekly', label: 'Claude and GPT Models Weekly', usedRatio: 0.31, resetAt: now + 2 * DAY + 2 * HOUR, windowDurationMinutes: 10_080 },
  ],
  ...extra,
});

const codexWeekly = (now: number, extra: Partial<OfficialQuotaAccount> = {}) => account(now, {
  accountKey: 'acct-codex', agentIds: ['ag-codex'], pluginId: 'codex', label: 'Codex',
  fetchedAt: now - MIN - 30 * 1000,
  windows: [{ id: 'weekly', label: 'Weekly', usedRatio: 0.23, resetAt: now + 4 * DAY + 5 * HOUR, windowDurationMinutes: 10_080 }],
  ...extra,
});

/** Limits with everything that can stand beside their bars; the Usage tab of an Agent shows the same (`&quota=1`). */
export const everyReset = (now: number): OfficialQuotaAccount => claude(now, { windows: [
  { id: '5h', label: '5h', usedRatio: 0.96, resetAt: now + 23 * HOUR + 58 * MIN, windowDurationMinutes: 300 },
  { id: '5h-opus', label: 'Opus 5h', usedRatio: 0.07, resetAt: now + 20_000, windowDurationMinutes: 300 },
  { id: 'daily', label: 'Daily', usedRatio: 0.7, resetAt: now - 1_000, windowDurationMinutes: 1_440 },
  { id: 'weekly', label: 'Weekly', usedRatio: 1, resetAt: now + 3 * DAY + 6 * HOUR, windowDurationMinutes: 10_080 },
  { id: 'weekly-both', label: 'Claude and GPT Models Weekly', usedRatio: 0, resetAt: null, windowDurationMinutes: 10_080 },
  { id: 'monthly', label: 'Monthly', usedRatio: 0.82, resetAt: now + 10 * DAY, windowDurationMinutes: 43_200 },
  { id: 'monthly-code', label: 'Monthly Code', usedRatio: 0.36, resetAt: now + 340 * DAY, windowDurationMinutes: 43_200 },
  { id: 'monthly-other', label: 'Monthly Other', usedRatio: null, resetAt: now + 8 * DAY, windowDurationMinutes: 43_200 },
] });

const signInRequired = (now: number) => account(now, {
  accountKey: 'acct-claude-team', agentIds: ['ag-claude-team'], pluginId: 'claude', label: 'Claude Team',
  eligibility: 'auth_required', status: 'auth_required', freshness: 'none', fetchedAt: null,
});

const notSupported = (now: number) => account(now, {
  accountKey: 'acct-dsh-harness', agentIds: ['ag-dsh'], pluginId: 'ai.deepseek.harness', label: 'DeepSeek Harness',
  eligibility: 'unsupported', status: 'unsupported', freshness: 'none', fetchedAt: null,
});

// ---------- seeds ----------

const NORMAL_AGENTS: AgentUsage[] = [
  { id: 'ag-codex', label: 'Codex', pluginId: 'codex', total: 2_480_000, cacheRead: 2_050_000 },
  { id: 'ag-claude', label: 'Claude Code', pluginId: 'claude', total: 1_960_000, cacheRead: 1_610_000 },
  { id: 'ag-kimi', label: 'Kimi', pluginId: 'kimi', total: 212_000, cacheRead: 96_000 },
];

const MIXED_WEEK: AgentUsage[] = [
  { id: 'ag-codex', label: 'Codex', pluginId: 'codex', total: 18_400_000, cacheRead: 15_200_000 },
  { id: 'ag-claude', label: 'Claude Code', pluginId: 'claude', total: 12_900_000, cacheRead: null },
  { id: 'ag-dsh', label: 'DeepSeek Harness', pluginId: 'ai.deepseek.harness', total: 2_310_000, cacheRead: 1_900_000 },
  { id: 'ag-grok', label: 'Grok', pluginId: 'grok', total: 1_240_000, cacheRead: null },
  { id: 'ag-agy', label: 'Antigravity', pluginId: 'io.gian.antigravity', total: 820_000, cacheRead: 610_000 },
  { id: 'ag-acme', label: 'Acme Relay', pluginId: 'io.acme.relay', total: 460_000, cacheRead: null },
  { id: null, label: 'Unknown agent', pluginId: null, total: 52_000, cacheRead: null },
];

/** The three newest beside two that report everything. */
const NINE_AGENTS: AgentUsage[] = [
  { id: 'nine-claude', label: 'Claude Code', pluginId: 'claude', total: 940_000, cacheRead: 710_000 },
  { id: 'nine-codex', label: 'Codex', pluginId: 'codex', total: 720_000, cacheRead: 540_000 },
  { id: 'nine-zcode', label: 'ZCode', pluginId: 'com.zhipu.zcode', total: 410_000, cacheRead: 260_000 },
  { id: 'nine-mcode', label: 'MiniMax Code', pluginId: 'io.minimax.code', total: 230_000, cacheRead: null },
  { id: 'nine-pi', label: 'Pi', pluginId: 'works.earendil.pi', total: 160_000, cacheRead: null },
];

const SEEDS: Record<MenubarSeedName, Seed> = {
  normal: {
    selection: { mode: 'calendar', period: 'day' },
    v2: true,
    today: NORMAL_AGENTS,
    range: NORMAL_AGENTS,
    quota: now => [chatgpt(now), claude(now), kimi(now)],
  },
  mixed: {
    selection: { mode: 'rolling', period: 'week' },
    v2: true,
    today: scale(MIXED_WEEK.slice(0, 5), 0.14),
    range: MIXED_WEEK,
    quota: now => [
      chatgpt(now),
      claude(now, { agentIds: ['ag-claude', 'ag-claude-review'] }),
      account(now, { accountKey: 'acct-dsh', agentIds: ['ag-dsh'], pluginId: 'ai.deepseek.harness', label: 'DeepSeek',
        balances: [{ currency: 'CNY', total: '126.40', granted: null, toppedUp: null }] }),
    ],
  },
  'quota-states': {
    selection: { mode: 'calendar', period: 'day' },
    v2: true,
    today: NORMAL_AGENTS,
    range: NORMAL_AGENTS,
    quota: now => [
      chatgpt(now),
      claude(now, { status: 'stale', freshness: 'stale', error: 'timeout', fetchedAt: now - 42 * MIN }),
      account(now, { accountKey: 'acct-agy-cli', agentIds: ['ag-agy'], pluginId: 'io.gian.antigravity', label: 'Antigravity',
        source: 'cli', freshness: 'stale', fetchedAt: now - 2 * HOUR,
        windows: [{ id: 'daily', label: 'Daily', usedRatio: 0.4, resetAt: now + 14 * HOUR, windowDurationMinutes: 1_440 }] }),
      kimi(now, { status: 'unverified', eligibility: 'unverified', freshness: 'none', fetchedAt: null, balances: [] }),
      account(now, { accountKey: 'acct-dsh', agentIds: ['ag-dsh'], pluginId: 'ai.deepseek.harness', label: 'DeepSeek',
        eligibility: 'auth_required', status: 'auth_required', freshness: 'none', fetchedAt: null }),
      account(now, { accountKey: 'acct-grok', agentIds: ['ag-grok'], pluginId: 'grok', label: 'Grok',
        status: 'error', freshness: 'none', error: 'rate_limited', fetchedAt: null }),
    ],
  },
  refresh: {
    selection: { mode: 'calendar', period: 'day' },
    v2: true,
    today: NORMAL_AGENTS,
    range: NORMAL_AGENTS,
    hangRefresh: true,
    quota: now => [
      chatgpt(now, { fetchedAt: now - 14 * MIN }),
      claude(now, { status: 'loading', freshness: 'none', fetchedAt: null, windows: [] }),
      kimi(now),
    ],
  },
  v1: {
    selection: { mode: 'calendar', period: 'week' },
    v2: false,
    today: NORMAL_AGENTS.map(agent => ({ ...agent, cacheRead: null })),
    range: scale(NORMAL_AGENTS, 5.6).map(agent => ({ ...agent, cacheRead: null })),
    quota: now => [chatgpt(now), kimi(now)],
  },
  empty: {
    selection: { mode: 'calendar', period: 'day' },
    v2: true,
    today: [],
    range: [],
    quota: now => [codexWeekly(now)],
  },
  live: {
    selection: { mode: 'calendar', period: 'day' },
    v2: true,
    today: [],
    range: [],
    quota: now => [kimiCode(now), antigravity(now), codexWeekly(now), signInRequired(now), notSupported(now)],
  },
  // Every official Agent; four of them report no usage.
  nine: {
    v2: true, selection: { mode: 'rolling', period: 'week' }, today: NINE_AGENTS, range: scale(NINE_AGENTS, 4), quota: nineQuota,
  },
  'near-limit': {
    selection: { mode: 'calendar', period: 'week' },
    v2: true,
    today: NORMAL_AGENTS,
    range: scale(NORMAL_AGENTS, 4.2),
    quota: now => [
      claude(now, { windows: [
        { id: '5h', label: '5h', usedRatio: 0.96, resetAt: now + 38 * MIN, windowDurationMinutes: 300 },
        { id: 'weekly', label: 'Weekly', usedRatio: 0.82, resetAt: now + 2 * DAY + 6 * HOUR, windowDurationMinutes: 10_080 },
        { id: 'weekly-opus', label: 'Weekly Opus', usedRatio: 1, resetAt: now + 2 * DAY + 6 * HOUR, windowDurationMinutes: 10_080 },
      ] }),
      chatgpt(now, { windows: [
        { id: '5h', label: '5h', usedRatio: 0.79, resetAt: now + 3 * HOUR + 5 * MIN, windowDurationMinutes: 300 },
        { id: 'weekly', label: 'Weekly', usedRatio: 0.41, resetAt: now + 3 * DAY + 4 * HOUR, windowDurationMinutes: 10_080 },
      ] }),
      kimiCode(now, { status: 'stale', freshness: 'stale', error: 'timeout', fetchedAt: now - 3 * HOUR }),
      codexWeekly(now, { accountKey: 'acct-codex-err', label: 'Codex', status: 'error', freshness: 'stale', error: 'rate_limited',
        fetchedAt: now - 52 * MIN, windows: [{ id: 'weekly', label: 'Weekly', usedRatio: 0.88, resetAt: now + 4 * DAY, windowDurationMinutes: 10_080 }] }),
      account(now, { accountKey: 'acct-grok', agentIds: ['ag-grok'], pluginId: 'grok', label: 'Grok',
        status: 'error', freshness: 'none', error: 'rate_limited', fetchedAt: null }),
      signInRequired(now),
    ],
  },
  resets: {
    selection: { mode: 'rolling', period: 'month' },
    v2: true,
    today: NORMAL_AGENTS,
    // One that has nearly everything, one of a few percent, one that rounds to none.
    range: [{ ...NORMAL_AGENTS[0]!, total: 980_000_000 }, NORMAL_AGENTS[1]!, { ...NORMAL_AGENTS[2]!, total: 61_000_000 }, MIXED_WEEK[6]!],
    quota: now => [
      everyReset(now),
      codexWeekly(now, { windows: [{ id: 'weekly', label: 'Weekly', usedRatio: 0.5, resetAt: null, windowDurationMinutes: 10_080 }] }),
      kimiCode(now, { status: 'stale', freshness: 'stale', error: 'timeout', fetchedAt: now - 3 * HOUR }),
    ],
  },
};

/** Fictional pending rows for the v1 snapshot only (the "before" Todo). */
const PENDING: MenubarTodo[] = [
  { sessionId: 'sess-demo-1', revision: 'r1', title: 'Review the release checklist', agentId: 'ag-codex', pluginId: 'codex', reason: 'approval' },
  { sessionId: 'sess-demo-2', revision: 'r1', title: 'Draft the onboarding email', agentId: 'ag-claude', pluginId: 'claude', reason: 'reply' },
  { sessionId: 'sess-demo-3', revision: 'r1', title: 'Summarize the test failures', agentId: 'ag-kimi', pluginId: 'kimi', reason: 'unread' },
];

/** The appearance the seeded bridge reports. Glass applies to an adjustable
 * (solid) skin only, at its default opacity, as the Desktop resolves it. */
export function seedAppearance(theme: 'warm' | 'dark', options: SeedAppearanceOptions = {}): MenubarAppearance {
  const skin = getSkinEntry(options.skin ?? (theme === 'dark' ? 'default-dark' : 'default-light'));
  const translucency = skin.translucency;
  if (options.theme) return { skin: skin.id, glass: false, opacity: 100, theme: options.theme };
  if (!options.glass || !translucency.adjustable) return { skin: skin.id, glass: false, opacity: 100 };
  return { skin: skin.id, glass: true, opacity: Math.round(translucency.defaultOpacity * 100) };
}

export function isMenubarSeed(value: string | null): value is MenubarSeedName {
  return !!value && (MENUBAR_SEEDS as readonly string[]).includes(value);
}

export interface SeedAppearanceOptions {
  /** A skin id from the catalog; defaults to the theme's default skin. */
  skin?: SkinId;
  /** Report a translucent (glass) frame at the skin's default opacity. */
  glass?: boolean;
  /** Report a Slack theme or the custom theme (0.8.5). */
  theme?: MenubarTheme;
  /** What the Host does (0.8.5); an answer when left out. */
  state?: MenubarSeedState;
}

/** loading: it never answers. offline: it doesn't from the start. lost: it
 *  answers once, then no more. quota-failed: the quota can't be read again.
 *  partial, started: what the numbers lack. models: with a list by model. */
export const MENUBAR_STATES = ['loading', 'offline', 'lost', 'quota-failed', 'partial', 'started', 'models'] as const;
export type MenubarSeedState = (typeof MENUBAR_STATES)[number];

/** A fake bridge for one seed. `skin` follows the harness theme unless the
 * options name one. */
export function createSeedBridge(name: MenubarSeedName, theme: 'warm' | 'dark', options: SeedAppearanceOptions = {}): GianMenubarBridge & { emit(change: MenubarChange): void } {
  const listeners = new Set<(change: MenubarChange) => void>();
  const seed = SEEDS[name];
  const { state } = options;
  let gone = state === 'offline';
  let leaving: ReturnType<typeof setTimeout> | undefined;
  const emit = (change: MenubarChange) => { for (const listener of listeners) listener(change); };
  const answer = async <T>(value: () => T): Promise<T> => {
    if (state === 'loading') return new Promise<T>(() => undefined);
    if (gone) throw new Error('Host unavailable');
    if (state === 'lost') leaving ??= setTimeout(() => { gone = true; emit({ type: 'local' }); }, 300);
    return value();
  };
  const told = (made: UsageSummaryV2): UsageSummaryV2 => ({
    ...made,
    ...(state === 'partial' && { coverage: 'partial' as const }),
    ...(state === 'started' && { trackingStartedAt: made.from + HOUR }),
    ...(state === 'models' && { byModel: made.byAgent.flatMap((agent, index) => [0.7, 0.3].map((part, at) => ({
      ...agent, id: `model-${index}-${at}`, label: `${agent.label} ${['large', 'small'][at]}`,
      totalTokens: Math.round(agent.totalTokens * part), activeTokens: Math.round(agent.activeTokens * part),
    }))) }),
  });
  const snapshotV2 = (selection: UsageSelection): MenubarSnapshotV2 => {
    const now = Date.now();
    const isSeedRange = selection.mode === seed.selection.mode && selection.period === seed.selection.period;
    const todaySelection: UsageSelection = { mode: 'calendar', period: 'day' };
    return {
      asOf: now,
      today: told(summary(todaySelection, seed.today, now)),
      selectedRange: told(summary(selection, isSeedRange ? seed.range : seed.today, now)),
      officialQuota: { asOf: now, accounts: seed.quota(now) },
    };
  };
  const quota = (): OfficialQuotaSnapshot => {
    const now = Date.now();
    return { asOf: now, accounts: seed.quota(now) };
  };
  let preferences: MenubarPreferences = { showTokens: true, showTodoCount: true, selection: seed.selection };
  const bridge: GianMenubarBridge & Partial<Pick<MenubarBridgeV2, 'getSnapshotV2'>> = {
    getSnapshot: selection => answer(() => {
      const next = snapshotV2(selection);
      const v1: MenubarSnapshot = {
        asOf: next.asOf,
        today: toV1Summary(next.today),
        selectedRange: toV1Summary(next.selectedRange),
        pendingTotal: 5,
        pending: PENDING,
      };
      return v1;
    }),
    getPending: async () => ({ pendingTotal: 5, pending: PENDING }),
    getQuota: () => (state === 'quota-failed' ? new Promise((_, fail) => { setTimeout(() => fail(new Error('Quota unavailable')), 200); }) : answer(quota)),
    refreshQuota: () => (seed.hangRefresh ? new Promise<OfficialQuotaSnapshot>(() => undefined) : Promise.resolve(quota())),
    getPreferences: async () => preferences,
    setPreferences: async next => { preferences = next; return next; },
    getAppearance: async () => seedAppearance(theme, options),
    navigate: async () => true,
    clearUsage: async () => ({ generation: 4 }),
    hide: async () => undefined,
    onChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  if (seed.v2) bridge.getSnapshotV2 = selection => answer(() => snapshotV2(selection));
  return Object.assign(bridge, { emit });
}
