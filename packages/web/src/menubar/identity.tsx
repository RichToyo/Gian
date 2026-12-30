import { Bot } from 'lucide-react';
import { AgentLogo, NO_AGENT_LOGO, builtInAgentLogo, canonicalAgentPluginId } from '../components/AgentLogo.js';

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
  if (!pluginId) return <Bot size={size} className={className} aria-hidden />;
  return (
    <AgentLogo
      proxy={canonicalAgentPluginId(pluginId)}
      logo={builtInAgentLogo(pluginId) ?? NO_AGENT_LOGO}
      fallback={label}
      size={size}
      className={className}
    />
  );
}
