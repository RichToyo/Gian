import type { BotAgentOption, BotAgentSupport, UserAgent } from '@gian/shared';

/**
 * Which Agents can run bots. A bot's conversation needs the Gian tools
 * (pa.routes, pa.delegate and the others). The Host serves them to an Agent
 * only when the Agent's Proxy declares, in its initialize answer, that it can
 * reach them (`integration.mcp.streamableHttp`). Nothing here is keyed by a
 * Proxy's name: each Agent's own Proxy answers for itself, and a new Proxy
 * version is asked again.
 */

const GIAN_TOOLS_CAPABILITY = 'integration.mcp.streamableHttp';

/** True when a Proxy's initialize capabilities let the Host give its Agent
 *  the Gian tools. */
export function providesGianTools(capabilities: Record<string, unknown>): boolean {
  return capabilities[GIAN_TOOLS_CAPABILITY] !== undefined;
}

/** What the owner reads when a bot's Agent can't run bots. */
export const BOT_AGENT_WITHOUT_TOOLS = "This Agent can't run bots: its Proxy doesn't give it the Gian tools.";
/** The refusal of a new bot on such an Agent. */
export const BOT_AGENT_REFUSED = `${BOT_AGENT_WITHOUT_TOOLS} Choose another Agent.`;
/** What earlier Hosts stored on a bot for the same cause. */
const EARLIER_BOT_AGENT_WITHOUT_TOOLS = 'This Agent does not provide Gian MCP tools required for a PA coordinator.';

/** A bot's stored conversation error, in today's words. */
export function plainConversationError(error: string | null): string | null {
  return error === EARLIER_BOT_AGENT_WITHOUT_TOOLS ? BOT_AGENT_WITHOUT_TOOLS : error;
}

/** An Agent entry of `GET /api/pa/bots`. */
export function botAgentOption(agent: { id: string; name: string }, canRunBots: BotAgentSupport): BotAgentOption {
  return { id: agent.id, name: agent.name, canRunBots, ...(canRunBots === 'no' ? { reason: BOT_AGENT_WITHOUT_TOOLS } : {}) };
}

interface AgentState {
  ready: boolean;
  plugin?: { version?: string | null } | null;
}

export interface BotAgentToolsDeps {
  agents: {
    listAgents(): Array<Pick<UserAgent, 'id' | 'pluginId'>>;
    agentStatus(id: string): Promise<AgentState>;
  } | null;
  /** The Agent's Proxy capabilities from its initialize answer. Starts (or
   *  borrows) an inspection Proxy for the Agent. */
  capabilities: (pluginId: string, agentId: string) => Promise<Record<string, unknown>>;
  /** An Agent's answer changed. */
  onChange?: (agentId: string) => void;
  now?: () => number;
  /** How long an answer stands before the Agent's state and Proxy version
   *  are looked at again. A Proxy is asked again only when its version
   *  changed. */
  recheckMs?: number;
  /** How long after a Proxy could not be asked before it is tried again. */
  retryMs?: number;
}

interface Fact {
  /** The Agent's Proxy (plugin id and version) the answer is about. */
  proxy: string;
  support: BotAgentSupport;
  /** Until when the answer stands without looking again. */
  until: number;
}

const RECHECK_MS = 60_000;
const RETRY_MS = 5 * 60_000;

/** Resolves after `promise` settles or after `ms`, whichever comes first. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  const settled = promise.then(() => undefined, () => undefined);
  if (!Number.isFinite(ms)) {
    await settled;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, ms));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The Host's answer per Agent, kept between requests. An Agent is asked at
 * most once per Proxy version while it answers; an Agent that is not ready
 * is `unknown`, never `no`.
 */
export class BotAgentTools {
  private readonly facts = new Map<string, Fact>();
  private readonly running = new Map<string, Promise<BotAgentSupport>>();

  constructor(private readonly deps: BotAgentToolsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The last answer for the Agent, without asking anything. */
  known(agentId: string): BotAgentSupport {
    return this.facts.get(agentId)?.support ?? 'unknown';
  }

  /** What an Agent's Proxy said in an initialize answer read elsewhere (the
   *  Host's start-up warm-up). */
  learn(agent: Pick<UserAgent, 'id' | 'pluginId'>, state: AgentState, capabilities: Record<string, unknown>): void {
    if (!state.ready) return;
    this.record(agent.id, proxyKey(agent.pluginId, state), providesGianTools(capabilities) ? 'yes' : 'no', this.recheckMs());
  }

  /** The Agent's answer, looked at again when it is due. Waits at most
   *  `waitMs` for that; a late answer reads `unknown`. */
  async check(agentId: string, waitMs = Number.POSITIVE_INFINITY): Promise<BotAgentSupport> {
    const fact = this.facts.get(agentId);
    if (fact && fact.until > this.now()) return fact.support;
    await within(this.refresh(agentId), waitMs);
    return this.known(agentId);
  }

  /** Answers for several Agents. Agents never asked before are waited for
   *  (at most `waitMs`); the others answer from what is known and are looked
   *  at again in the background when due. */
  async support(agentIds: readonly string[], waitMs: number): Promise<Map<string, BotAgentSupport>> {
    const first: Promise<BotAgentSupport>[] = [];
    for (const id of agentIds) {
      const fact = this.facts.get(id);
      if (fact && fact.until > this.now()) continue;
      const asking = this.refresh(id);
      if (!fact) first.push(asking);
    }
    if (first.length) await within(Promise.allSettled(first), waitMs);
    return new Map(agentIds.map((id) => [id, this.known(id)]));
  }

  private recheckMs(): number {
    return this.deps.recheckMs ?? RECHECK_MS;
  }

  private refresh(agentId: string): Promise<BotAgentSupport> {
    const running = this.running.get(agentId);
    if (running) return running;
    const work = this.ask(agentId).finally(() => this.running.delete(agentId));
    this.running.set(agentId, work);
    return work;
  }

  private async ask(agentId: string): Promise<BotAgentSupport> {
    const { agents } = this.deps;
    const agent = agents?.listAgents().find((candidate) => candidate.id === agentId);
    if (!agents || !agent) return this.record(agentId, '', 'unknown', this.recheckMs());
    let state: AgentState;
    try {
      state = await agents.agentStatus(agentId);
    } catch {
      return this.record(agentId, '', 'unknown', this.deps.retryMs ?? RETRY_MS);
    }
    const proxy = proxyKey(agent.pluginId, state);
    if (!state.ready) return this.record(agentId, proxy, 'unknown', this.recheckMs());
    const prior = this.facts.get(agentId);
    // The same Proxy gives the same answer: no need to start it again.
    if (prior && prior.proxy === proxy && prior.support !== 'unknown')
      return this.record(agentId, proxy, prior.support, this.recheckMs());
    try {
      const capabilities = await this.deps.capabilities(agent.pluginId, agentId);
      return this.record(agentId, proxy, providesGianTools(capabilities) ? 'yes' : 'no', this.recheckMs());
    } catch {
      return this.record(agentId, proxy, 'unknown', this.deps.retryMs ?? RETRY_MS);
    }
  }

  private record(agentId: string, proxy: string, support: BotAgentSupport, forMs: number): BotAgentSupport {
    const before = this.known(agentId);
    this.facts.set(agentId, { proxy, support, until: this.now() + forMs });
    if (before !== support) {
      try {
        this.deps.onChange?.(agentId);
      } catch (error) {
        console.warn('[pa] bot Agent change hint failed:', error instanceof Error ? error.message : error);
      }
    }
    return support;
  }
}

function proxyKey(pluginId: string, state: AgentState): string {
  return `${pluginId}@${state.plugin?.version ?? ''}`;
}
