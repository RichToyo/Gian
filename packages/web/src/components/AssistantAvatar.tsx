import type { CSSProperties } from 'react';
import { AgentLogo } from './AgentLogo.js';
import { IdentityFace } from '../identity/IdentityFace.js';
import { remoteLook, useBotLook, type IdentityLook } from '../identity/looks.js';
import { tip } from '../ui/index.js';
import '../styles/assistant-avatar.css';

/**
 * A bot's face (PRD §8, M0.6): its Rev 4 look from the shared resolver —
 * the uploaded image, else its initial on its colour — as a rounded tile,
 * and optionally the Agent it runs on as a small badge in the corner. A
 * remote bot shows only what its home host supplies (read-only).
 *
 * `icon` is the 0.7.6 look and is no longer drawn; `color` (0.7.6) only
 * seeds the default letter colour of a bot nobody picked a look for.
 */
export function AssistantAvatar({
  name,
  seed,
  color,
  look: hostLook,
  agentProxy = null,
  agentName,
  size = 28,
  className = '',
  remote,
}: {
  name: string;
  /** Stable identity (the bot id). */
  seed?: string;
  /** @deprecated 0.7.6 icon: ignored (Rev 4 has no icons). */
  icon?: string | null;
  color?: string | null;
  look?: IdentityLook | null;
  /** The main Agent's proxy, shown as the corner badge. */
  agentProxy?: string | null;
  agentName?: string;
  size?: number;
  className?: string;
  /** A bot from another host: its image URL if it sent one. */
  remote?: { avatarUrl?: string | null };
}) {
  const id = seed ?? name;
  const local = useBotLook({ id, color, look: hostLook });
  const look = remote ? remoteLook({ id, name, avatarUrl: remote.avatarUrl }) : local;
  const badge = Math.max(10, Math.round(size * 0.4));
  const style = { '--aa-size': `${size}px`, '--aa-badge': `${badge}px` } as CSSProperties;
  return (
    <span
      className={`assistant-avatar ${className}`.trim()}
      style={style}
      role="img"
      aria-label={name}
      data-look={look.kind}
      data-color={look.color}
      data-remote={remote ? 'true' : undefined}
    >
      <IdentityFace name={name} look={look} size={size} shape="tile" />
      {agentProxy && size >= 18 && (
        <span className="aa-badge" {...tip(agentName)} aria-hidden="true">
          <AgentLogo proxy={agentProxy} fallback={agentName ?? agentProxy} size={badge - 2} />
        </span>
      )}
    </span>
  );
}

/** A bot's avatar from its view (id, name, 0.7.6 colour). */
export function BotAvatar({ bot, size = 20, className, remote }: {
  bot: { id: string; name: string; icon?: string | null; color?: string | null; look?: IdentityLook | null };
  size?: number;
  className?: string;
  remote?: { avatarUrl?: string | null };
}) {
  return <AssistantAvatar name={bot.name} seed={bot.id} color={bot.color} look={bot.look} size={size} className={className} remote={remote} />;
}
