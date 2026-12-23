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

/** Legacy executor ids the Host still accepts for the canonical pluginId. */
const AGENT_ID_ALIASES: Readonly<Record<string, string>> = {
  dsh: 'ai.deepseek.harness',
  'deepseek-harness': 'ai.deepseek.harness',
  zcode: 'com.zhipu.zcode',
  antigravity: 'io.gian.antigravity',
  agy: 'io.gian.antigravity',
};

/** The canonical pluginId for an Agent identity (resolves legacy aliases). */
export function canonicalAgentPluginId(id: string): string {
  const trimmed = id.trim();
  return AGENT_ID_ALIASES[trimmed] ?? trimmed;
}

/** Agents whose logos ship inside the app (the Host's built-in logo set). */
const BUILT_IN_AGENT_LOGO_IDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'kimi',
  'grok',
  'ai.deepseek.harness',
  'com.zhipu.zcode',
  'io.gian.antigravity',
]);

/**
 * The built-in logo for an Agent, or null when the app ships none for it.
 * The slim signed catalog carries no logo assets, so catalog items never
 * supply logo URLs to the Web: callers use this local logo and fall back to
 * their neutral monogram or icon when it is null.
 */
export function builtInAgentLogo(pluginId: string | null | undefined): AgentLogoSource | null {
  if (!pluginId) return null;
  const canonical = canonicalAgentPluginId(pluginId);
  return BUILT_IN_AGENT_LOGO_IDS.has(canonical) ? proxyLogoSource(canonical) : null;
}
