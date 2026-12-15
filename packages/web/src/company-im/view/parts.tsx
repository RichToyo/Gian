/** Small shared pieces for the company IM view: avatars, host badges, a toast. */
import { useEffect, useState } from 'react';
import { Laptop, WifiOff } from 'lucide-react';
import type { ImMember } from '../types.js';

function lane(id: string): number {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (h % 8) + 1;
}

/** The Default avatar: initial letter on one of the 8 colours (Rev 4 #1). */
export function MemberAvatar({ member, size = 32, fallback = '?' }: { member: ImMember | undefined; size?: number; fallback?: string }) {
  const name = member?.display_name ?? fallback;
  return (
    <span className={`ima-av${member?.kind === 'bot' ? ' bot' : ''}${member?.status === 'offboarded' ? ' gone' : ''}`} aria-hidden
          style={{ width: size, height: size, fontSize: Math.round(size * 0.42), ['--ima-lane' as string]: `var(--lane-${lane(member?.id ?? name)})` }}>
      {name.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}

/** Where a remote Bot runs (P3: host on hover; the badge shows the host). */
export function HostBadge({ member, offline = false }: { member: ImMember; offline?: boolean }) {
  if (member.kind !== 'bot' || member.is_local || !member.host_label) return null;
  return (
    <span className={`ima-host${offline ? ' off' : ''}`} title={`Runs on ${member.host_label}`} data-testid="im-host-badge">
      {offline ? <WifiOff aria-hidden /> : <Laptop aria-hidden />}@ {member.host_label}
    </span>
  );
}

export function MemberTags({ member }: { member: ImMember }) {
  return (
    <>
      {member.kind === 'bot' && <span className="ima-tag">{member.is_local ? 'Your bot' : 'Bot'}</span>}
      <HostBadge member={member} />
      {member.status === 'offboarded' && <span className="ima-tag gone" data-testid="im-offboarded">Deactivated</span>}
      {member.access === 'read_only' && <span className="ima-tag" data-testid="im-read-only">Read-only</span>}
    </>
  );
}

let toastListener: ((text: string) => void) | null = null;
export function imToast(text: string) { toastListener?.(text); }

export function ImToaster() {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    toastListener = value => setText(value);
    return () => { toastListener = null; };
  }, []);
  useEffect(() => {
    if (!text) return;
    const timer = setTimeout(() => setText(null), 2600);
    return () => clearTimeout(timer);
  }, [text]);
  return text ? <div className="ima-toast" role="status" data-testid="im-toast">{text}</div> : null;
}
