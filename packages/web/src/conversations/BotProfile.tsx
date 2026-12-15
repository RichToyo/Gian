/**
 * The lightweight bot profile (PRD §4.3, P6): clicking a bot's avatar or
 * name in a channel shows its name, host, status, where it is active and a
 * one-line charter, with `Open in Bots` (this Gian's bots only: an
 * entity-level view switch) and `Message`. A remote bot's profile shows its
 * host and connection instead of the jump.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Hash, MessageSquare } from 'lucide-react';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import type { BotLook } from './ConversationMessages.js';
import { HostBadge } from './ConversationSidebar.js';
import type { Presence } from './im-sidebar-model.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export interface BotProfileData {
  id: string;
  look: BotLook;
  /** This Gian's bot (it has a page in Bots & Sessions). */
  local: boolean;
  host: { name: string; connected: boolean } | null;
  presence: Presence;
  /** The first line of its instructions; null when there is none (or remote). */
  charter: string | null;
  /** The channels it is a member of, by title. */
  activeIn: string[];
}

/** The first non-empty line of a bot's instructions, trimmed to one line. */
export function charterOf(instructions: string | null | undefined): string | null {
  const line = (instructions ?? '').split('\n').map(item => item.replace(/^#+\s*/, '').trim()).find(Boolean);
  if (!line) return null;
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

export function BotProfilePopover({ profile, anchor, onClose, onOpenInBots, onMessage }: {
  profile: BotProfileData;
  anchor: HTMLElement | null;
  onClose: () => void;
  onOpenInBots?: () => void;
  onMessage?: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const box = anchor?.getBoundingClientRect();
    const width = 300;
    const left = Math.max(8, Math.min((box?.left ?? 80), (globalThis.innerWidth || 1200) - width - 8));
    setAt({ top: (box?.bottom ?? 80) + 6, left });
  }, [anchor]);
  useEffect(() => {
    ref.current?.focus();
    const away = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node) && !anchor?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [anchor, onClose]);
  const status = t(`im.presence.${profile.presence}`);
  return (
    <div className="cv-profile" role="dialog" aria-label={fill(t('im.profile.label'), { bot: profile.look.name })} tabIndex={-1} ref={ref}
         data-testid={`bot-profile-${profile.id}`} style={at ? { top: at.top, left: at.left } : undefined}
         onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
      <div className="cv-profile-h">
        <span className="cv-dm-av">
          <BotAvatar bot={profile.look} size={44} />
          <i className="cv-presence" data-presence={profile.presence} aria-hidden />
        </span>
        <div className="cv-profile-who">
          <div className="cv-profile-n"><b>{profile.look.name}</b>{profile.host && <HostBadge host={profile.host} />}</div>
          <div className="cv-profile-s" data-testid="bot-profile-status">
            {profile.local ? `${t('im.profile.thisMac')} · ${status}` : status}
          </div>
        </div>
      </div>
      {profile.charter && <p className="cv-profile-c" data-testid="bot-profile-charter">{profile.charter}</p>}
      {profile.activeIn.length > 0 && (
        <div className="cv-profile-in">
          <span>{t('im.profile.activeIn')}</span>
          {profile.activeIn.map(title => <span key={title} className="cv-profile-ch"><Hash aria-hidden />{title}</span>)}
        </div>
      )}
      {!profile.local && <p className="cv-profile-note">{t('im.profile.remoteNote')}</p>}
      <div className="cv-profile-a">
        {onMessage && <button type="button" className="cv-li-btn" data-testid="bot-profile-message" onClick={onMessage}><MessageSquare aria-hidden />{t('im.profile.message')}</button>}
        {profile.local && onOpenInBots && (
          <button type="button" className="cv-li-btn primary" data-testid="bot-profile-open-bots" onClick={onOpenInBots}>
            <ArrowUpRight aria-hidden />{t('im.profile.openInBots')}
          </button>
        )}
      </div>
    </div>
  );
}
