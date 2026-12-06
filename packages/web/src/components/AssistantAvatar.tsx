import type { CSSProperties } from 'react';
import { DEFAULT_BOT_ICON, defaultBotColor, isBotColor, isBotIcon, type BotColor, type BotIcon } from '@gian/shared';
import { AgentLogo } from './AgentLogo.js';
import { BOT_ICON_GLYPHS } from '../bots/bot-icons.js';
import '../styles/assistant-avatar.css';

/**
 * A bot's face: a tinted rounded tile in its colour with its icon (both the
 * owner's pick; the bot icon and a colour by id until then), and optionally
 * the Agent it runs on as a small badge in the corner.
 */
export function AssistantAvatar({
  name,
  seed,
  icon,
  color,
  agentProxy = null,
  agentName,
  size = 28,
  className = '',
}: {
  name: string;
  /** Stable identity (the bot id): picks the colour until one is chosen. */
  seed?: string;
  icon?: string | null;
  color?: string | null;
  /** The main Agent's proxy, shown as the corner badge. */
  agentProxy?: string | null;
  agentName?: string;
  size?: number;
  className?: string;
}) {
  const shownIcon: BotIcon = isBotIcon(icon) ? icon : DEFAULT_BOT_ICON;
  const shownColor: BotColor = isBotColor(color) ? color : defaultBotColor(seed ?? name);
  const Glyph = BOT_ICON_GLYPHS[shownIcon];
  const badge = Math.max(10, Math.round(size * 0.4));
  const style = { '--aa-size': `${size}px`, '--aa-badge': `${badge}px` } as CSSProperties;
  return (
    <span
      className={`assistant-avatar ${className}`.trim()}
      style={style}
      role="img"
      aria-label={name}
      data-icon={shownIcon}
      data-color={shownColor}
    >
      <span className="aa-tile" aria-hidden="true">
        <Glyph className="aa-glyph" size={Math.round(size * 0.62)} strokeWidth={size < 20 ? 2 : 1.75} aria-hidden />
      </span>
      {agentProxy && size >= 18 && (
        <span className="aa-badge" title={agentName} aria-hidden="true">
          <AgentLogo proxy={agentProxy} fallback={agentName ?? agentProxy} size={badge - 2} />
        </span>
      )}
    </span>
  );
}

/** A bot's avatar from its view (icon, colour, id, name). */
export function BotAvatar({ bot, size = 20, className }: {
  bot: { id: string; name: string; icon?: string | null; color?: string | null };
  size?: number;
  className?: string;
}) {
  return <AssistantAvatar name={bot.name} seed={bot.id} icon={bot.icon} color={bot.color} size={size} className={className} />;
}
