import { AgentLogo, proxyLogoSource } from '../components/AgentLogo.js';
import { ICON, SvgIcon } from './icons.js';

/* Legacy executor ids the Host still accepts for the canonical pluginId. */
const AGENT_ID_ALIASES: Readonly<Record<string, string>> = {
  cc: 'claude',
  'cc-proxy': 'claude',
  'codex-proxy': 'codex',
  'kimi-proxy': 'kimi',
  dsh: 'ai.deepseek.harness',
  'dsh-proxy': 'ai.deepseek.harness',
  'deepseek-harness': 'ai.deepseek.harness',
  zcode: 'com.zhipu.zcode',
  antigravity: 'io.gian.antigravity',
  agy: 'io.gian.antigravity',
};

/* Agents whose logos ship inside the app (the Host's built-in logo set). The
 * same list lives in the 0.8.3 WS-2 agent-logos helper; consolidate once both
 * are on main. */
const BUILT_IN_LOGO_IDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'kimi',
  'grok',
  'ai.deepseek.harness',
  'com.zhipu.zcode',
  'io.gian.antigravity',
]);

export function canonicalPluginId(pluginId: string): string {
  return AGENT_ID_ALIASES[pluginId] ?? pluginId;
}

/** True when the app ships a local logo for this Agent identity. */
export function hasBuiltInLogo(pluginId: string | null): boolean {
  return !!pluginId && BUILT_IN_LOGO_IDS.has(canonicalPluginId(pluginId));
}

/** Agent identity mark for panel rows: the built-in local logo (light/dark via
 * CSS) for known Agents, the name's monogram for any other pluginId (no
 * request), and the app's generic bot geometry when the identity is unknown
 * or mixed. Never a colored dot. */
export function AgentMark({
  pluginId,
  label,
  size,
  className,
}: {
  pluginId: string | null;
  label?: string;
  size: number;
  className?: string;
}) {
  if (!pluginId) {
    return (
      <span
        className={`mb-agent-generic${className ? ` ${className}` : ''}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <SvgIcon d={ICON.bot} size={Math.max(10, size - 2)} />
      </span>
    );
  }
  const canonical = canonicalPluginId(pluginId);
  return (
    <AgentLogo
      proxy={canonical}
      logo={BUILT_IN_LOGO_IDS.has(canonical) ? proxyLogoSource(canonical) : { light: '', dark: '' }}
      fallback={label}
      size={size}
      className={className}
    />
  );
}

/* Bar tint for a known Agent identity, reusing the existing brand tokens from
 * tokens.css; anything unknown falls back to the accent. */
const AGENT_BAR_TOKENS: Record<string, string> = {
  claude: 'var(--claude)',
  codex: 'var(--codex)',
  kimi: 'var(--kimi)',
  'ai.deepseek.harness': 'var(--dsh)',
};

export function agentBarColor(pluginId: string | null): string {
  return (pluginId && AGENT_BAR_TOKENS[canonicalPluginId(pluginId)]) || 'var(--accent)';
}
