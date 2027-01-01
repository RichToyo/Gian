/**
 * A stand-in for the Host's part of Settings › Delegation (v0.8.8). What it
 * says is recorded from the real one with nine made-up agents
 * (routing-host.json; of a candidate only what the page reads), and
 * delegation-page.test.tsx compares the two. Tests and the harness use it.
 */
import type { OfficialQuotaSnapshot, UserAgentStatus } from '@gian/shared';
import type { RouteCandidate, RoutingProfile, RoutingProfileFields } from '../../src/api.js';
import recorded from './routing-host.json';

export interface Answer { method: string; path: string; sent?: unknown; status: number; body: unknown }
export const ROUTING_ANSWERS = recorded as unknown as Record<string, Answer>;
const said = <T,>(key: string): T => structuredClone(ROUTING_ANSWERS[key]!.body) as T;

const PROFILES = '/api/pa/routing-profiles';
const KINDS = ['claude', 'codex', 'kimi', 'grok', 'io.gian.antigravity', 'com.zhipu.zcode', 'io.minimax.code', 'claude', 'ai.deepseek.harness'];
const FIELDS = ['planLabel', 'poolWeight', 'pacingMode', 'specialties', 'allowedDifficulties', 'maxEffort', 'paDelegationEnabled', 'exclusionReason', 'lowWaterRatio'];

export class RoutingHost {
  profiles: RoutingProfile[] = said<{ profiles: RoutingProfile[] }>('defaults').profiles;
  /** What it has for an agent that nobody said anything about. */
  readonly defaults = new Map(this.profiles.map(profile => [profile.agentId, profile]));
  agents: UserAgentStatus[] = this.profiles.map(({ agentId }, index) => ({
    id: agentId, name: agentId.replace(/^ag-./, start => start.slice(3).toUpperCase()), pluginId: KINDS[index]!, proxy: null, proxyName: KINDS[index]!, enabled: agentId !== 'ag-inlet', ready: true,
    cliPath: null, defaults: { model: '', thinking: '', mode: '' }, cli: { state: 'ready', path: null, version: '1.0.0', source: 'path' },
    plugin: { state: 'ready', path: null, version: '1.0.0', source: 'path', defaults: { model: '', thinking: '', mode: '' } }, officialInstallUrl: null,
  }) as unknown as UserAgentStatus);
  quota = { ...said<OfficialQuotaSnapshot>('quota') };
  features: Record<string, unknown> = said<{ features: Record<string, unknown> }>('capabilities').features;
  requests: Array<{ method: string; path: string; body?: unknown }> = [];
  /** From before it, broken, or nobody can take anything. */
  state: 'older' | 'broken' | 'nobody' | null = null;
  private saves = 0;

  constructor(which: 'defaults' | 'all' = 'defaults') {
    if (which === 'all') this.profiles = said<{ profiles: RoutingProfile[] }>('all').profiles;
    // The windows that were recorded are over by now.
    const later = Date.now() - this.quota.asOf;
    this.quota.accounts = this.quota.accounts.map(account => ({ ...account, windows: account.windows.map(window => ({ ...window, resetAt: window.resetAt && window.resetAt + later })) }));
  }

  /** Only these agents are left. */
  keep(...ids: string[]): this {
    this.profiles = this.profiles.filter(profile => ids.includes(profile.agentId));
    this.agents = this.agents.filter(agent => ids.includes(agent.id));
    return this;
  }

  profile = (agentId: string): RoutingProfile => this.profiles.find(profile => profile.agentId === agentId)!;
  /** Somebody else saves something. */
  change(agentId: string, change: Partial<RoutingProfile>): void {
    this.profiles = this.profiles.map(profile => (profile.agentId === agentId ? { ...profile, ...change, updatedAt: this.now() } : profile));
  }
  private now = (): string => `2026-12-31 16:00:${String(this.saves += 1).padStart(2, '0')}`;

  respond(url: string, init?: RequestInit): Response | null {
    const method = init?.method ?? 'GET';
    const { pathname: path, searchParams } = new URL(url, 'http://host.invalid');
    if (path === '/api/capabilities') return Response.json({ version: '0.8.8', features: this.features });
    if (path === '/api/agents') return Response.json({ agents: this.agents });
    if (path === '/api/agents/official-quota') return Response.json(this.quota);
    if (path !== '/api/pa/routes' && !path.startsWith(PROFILES)) return null;
    const body = init?.body ? JSON.parse(String(init.body)) as Partial<RoutingProfileFields> : undefined;
    this.requests.push({ method, path: url, ...(body && { body }) });
    const as = (key: string) => { const { status, body: words } = ROUTING_ANSWERS[key]!; return status === 204 ? new Response(null, { status }) : typeof words === 'string' ? new Response(words, { status }) : Response.json(words, { status }); };
    if (this.state === 'older') return as('older');
    if (this.state === 'broken') return as('broken');
    if (path === PROFILES) return Response.json({ profiles: this.profiles });
    if (path === '/api/pa/routes') {
      if (this.state === 'nobody' || this.profiles.length === 0) return as('nobody');
      if (/[^a-z0-9_,-]/.test(searchParams.get('tags') ?? '')) return as('routes-bad-tag');
      return Response.json({ candidates: this.candidates(searchParams.get('difficulty')!) });
    }
    const agentId = decodeURIComponent(path.slice(PROFILES.length + 1));
    if (!this.profile(agentId)) return as('gone');
    if (method === 'DELETE') {
      this.profiles = this.profiles.map(profile => (profile.agentId === agentId ? this.defaults.get(agentId)! : profile));
      return as('delete');
    }
    const wrong = this.refusal(body!);
    if (wrong) return as(wrong);
    const { agentId: _id, updatedAt: _at, ...defaults } = this.defaults.get(agentId)!;
    const sorted = (list: readonly string[]) => [...new Set(list.map(one => one.toLowerCase()))].sort();
    const saved: RoutingProfile = { agentId, ...defaults, ...body, updatedAt: this.now() };
    saved.specialties = sorted(saved.specialties);
    saved.allowedDifficulties = sorted(saved.allowedDifficulties);
    this.profiles = this.profiles.map(profile => (profile.agentId === agentId ? saved : profile));
    return Response.json({ profile: saved });
  }

  /** The recorded answer that fits, in the Host's order of looking. */
  private refusal(sent: Partial<RoutingProfileFields>): string | null {
    if (Object.keys(sent).some(key => !FIELDS.includes(key))) return 'bad-field';
    if ([sent.planLabel, sent.exclusionReason].some(text => text !== undefined && (new TextEncoder().encode(text).length > 512 || /\p{Cc}/u.test(text)))) return 'bad-label';
    if (sent.poolWeight !== undefined && !(sent.poolWeight > 0 && sent.poolWeight <= 100)) return 'bad-weight';
    if (sent.lowWaterRatio !== undefined && !(sent.lowWaterRatio >= 0 && sent.lowWaterRatio <= 1)) return 'bad-ratio';
    if (sent.pacingMode !== undefined && !['auto', 'rolling_and_weekly', 'weekly_only', 'monthly_and_short'].includes(sent.pacingMode)) return 'bad-pacing';
    if (sent.maxEffort && !['low', 'medium', 'high', 'xhigh'].includes(sent.maxEffort)) return 'bad-effort';
    if (sent.allowedDifficulties?.some(one => !['simple', 'standard', 'complex'].includes(one))) return 'bad-difficulty';
    if ((sent.specialties?.length ?? 0) > 32) return 'bad-many-tags';
    return sent.specialties?.some(tag => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tag.toLowerCase())) ? 'bad-tags' : null;
  }

  /** The recorded candidates with the profiles as they are now. */
  private candidates(difficulty: string): RouteCandidate[] {
    const all = said<{ candidates: RouteCandidate[] }>(`routes-${difficulty}`).candidates.flatMap((candidate): RouteCandidate[] => {
      const profile = this.profile(candidate.agentId);
      if (!profile) return [];
      const why = !profile.paDelegationEnabled ? (profile.exclusionReason ? `PA delegation disabled: ${profile.exclusionReason}` : 'PA delegation disabled for this agent')
        : profile.allowedDifficulties.length > 0 && !profile.allowedDifficulties.includes(difficulty) ? 'Requested difficulty is not allowed by this agent\'s routing profile' : '';
      const reasons = candidate.reasons.filter(reason => reason !== candidate.excludedReason);
      return [{ ...candidate, profile, excluded: why !== '', excludedReason: why, reasons: why ? [...reasons, why] : reasons }];
    }).sort((a, b) => Number(a.excluded) - Number(b.excluded));
    return all.map((candidate, index) => ({ ...candidate, recommended: index === 0 && !candidate.excluded }));
  }
}
