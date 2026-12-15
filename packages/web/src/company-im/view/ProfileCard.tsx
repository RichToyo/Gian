/**
 * A member's profile card (P6 / R6-D10): name, @handle, kind, host, and
 * the read-only and deactivated states. Message opens a DM; a local Bot
 * also gets Open in Bots. Deactivated people can't be messaged.
 */
import { useEffect, useRef } from 'react';
import { Bot, CircleSlash, Eye, Laptop, MessageSquare, X } from 'lucide-react';
import type { ImMember } from '../types.js';
import { MemberAvatar, MemberTags } from './parts.js';

export function ProfileCard({ member, me, at, onClose, onMessage, onOpenBot }: {
  member: ImMember; me: string; at: { x: number; y: number } | null; onClose: () => void;
  onMessage: () => void; onOpenBot?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    const onDown = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('pointerdown', onDown); };
  }, [onClose]);
  const gone = member.status === 'offboarded';
  const style = at ? { left: Math.min(at.x, window.innerWidth - 340), top: Math.min(at.y + 8, window.innerHeight - 320) } : undefined;
  return (
    <div ref={ref} className={`ima-profile${at ? ' floating' : ''}`} role="dialog" aria-label={`${member.display_name} profile`} style={style}
         data-testid="im-profile" data-member={member.id}>
      <button type="button" className="ima-ibtn ima-profile-x" aria-label="Close" onClick={onClose}><X /></button>
      <div className="ima-profile-top">
        <MemberAvatar member={member} size={48} />
        <div>
          <div className="ima-profile-name">{member.display_name}</div>
          <div className="ima-profile-handle">@{member.handle}</div>
        </div>
      </div>
      <div className="ima-profile-tags"><MemberTags member={member} /></div>
      <ul className="ima-profile-lines">
        {member.kind === 'bot' && (
          <li><Bot aria-hidden />{member.is_local ? 'Your bot. It runs on this Mac; replies only, its instructions and memory stay here.'
            : `A colleague’s bot. It runs on ${member.host_label ?? 'their Mac'}; you can message it but not change it.`}</li>
        )}
        {member.kind === 'bot' && member.host_label && <li><Laptop aria-hidden />Host: {member.host_label}</li>}
        {member.access === 'read_only' && <li data-testid="im-profile-read-only"><Eye aria-hidden />Read-only on this server: can read the rooms they’re in, but not post.</li>}
        {gone && <li data-testid="im-profile-offboarded"><CircleSlash aria-hidden />Deactivated. Their messages stay; they can’t receive new ones.</li>}
      </ul>
      {member.id !== me && (
        <div className="ima-profile-acts">
          <button type="button" className="btn sm primary" disabled={gone} onClick={onMessage} data-testid="im-profile-message">
            <MessageSquare aria-hidden />Message
          </button>
          {member.kind === 'bot' && member.is_local && onOpenBot && (
            <button type="button" className="btn sm secondary" onClick={onOpenBot}>Open in Bots</button>
          )}
        </div>
      )}
    </div>
  );
}
