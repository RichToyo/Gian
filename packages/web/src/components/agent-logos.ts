import { officialAgent } from '../agents/official-agents.js';

/**
 * Agent logo sources (no React, no I/O). The Host serves each built-in
 * Agent logo at `/api/proxies/{pluginId}/logo/{light|dark}`.
 */

export interface AgentLogoSource {
  light: string;
  dark: string;
}

/** `proxy` accepts any Agent identity string — the live `pluginId` or the
 *  legacy official-kind alias; the Host logo route resolves both. */
export function proxyLogoSource(proxy: string): AgentLogoSource {
  return {
    light: `/api/proxies/${proxy}/logo/light`,
    dark: `/api/proxies/${proxy}/logo/dark`,
  };
}

/** No logo: `AgentLogo` renders the name's monogram and requests nothing. */
export const NO_AGENT_LOGO: AgentLogoSource = { light: '', dark: '' };

/** The canonical pluginId for an Agent identity (resolves legacy aliases). */
export function canonicalAgentPluginId(id: string): string {
  return officialAgent(id)?.pluginId ?? id.trim();
}

/**
 * The built-in logo for an Agent, or null when the app ships none for it.
 * The slim signed catalog carries no logo assets, so catalog items never
 * supply logo URLs to the Web: callers use this local logo and fall back to
 * their neutral monogram or icon when it is null.
 */
export function builtInAgentLogo(pluginId: string | null | undefined): AgentLogoSource | null {
  const agent = officialAgent(pluginId);
  return agent ? proxyLogoSource(agent.pluginId) : null;
}
