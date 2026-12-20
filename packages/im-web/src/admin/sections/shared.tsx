import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { duration, num } from '../model';
import type { AdminDevice, ServerStatus } from '../types';
import { Icon } from '../ui';

export const hostIcon = (device: Pick<AdminDevice, 'platform' | 'label'>) => device.platform === 'ios' ? 'smartphone' : /mini|imac|studio/i.test(device.label) ? 'monitor' : 'laptop';

/** Token-only inline style hook for avatar colours (lint allows var() refs). */
export const tint = (color: string) => ({ '--bot-c': color }) as CSSProperties;

export function Av({ icon, text, color, src, alt, className = '' }: {
  icon?: string;
  text?: string;
  color?: string;
  src?: string | null;
  alt?: string;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imageSrc = src && failedSrc !== src ? src : null;
  return (
    <span className={`av${imageSrc ? ' pic' : ''} ${className}`.trim()} style={color ? tint(color) : undefined} aria-hidden={imageSrc && alt ? undefined : 'true'}>
      {imageSrc
        ? <img src={imageSrc} alt={alt ?? ''} draggable={false} onError={() => setFailedSrc(imageSrc)} />
        : (icon ? <Icon name={icon} /> : text)}
    </span>
  );
}

/** Highlights and scrolls to a row when the console jumped to it. */
export function useJumpTarget(active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (active) ref.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); }, [active]);
  return ref;
}

export function LimitsList({ status }: { status?: ServerStatus }) {
  const limits = status?.limits;
  const window = (seconds: unknown) => typeof seconds === 'number' ? duration(seconds) : '—';
  return <dl className="kv">
    <dt>WebSocket heartbeat</dt><dd>{typeof limits?.ws_heartbeat_seconds === 'number' ? `${limits.ws_heartbeat_seconds} s` : '—'}</dd>
    <dt>Enroll rate limit</dt><dd>{num(limits?.enroll_rate_limit_max)} per {window(limits?.enroll_rate_limit_window_seconds)} per IP</dd>
    <dt>Admin sign-in attempts</dt><dd>{num(limits?.admin_login_max_attempts)} per {window(limits?.admin_login_window_seconds)}</dd>
  </dl>;
}

export function Card({ title, icon, right, pad0, id, className = '', children }: { title: ReactNode; icon?: string; right?: ReactNode; pad0?: boolean; id?: string; className?: string; children: ReactNode }) {
  return <section className={`card${pad0 ? ' pad0' : ''} ${className}`} id={id} aria-labelledby={id ? `${id}-title` : undefined}>
    <div className="ch">{icon && <Icon name={icon} />}<h2 id={id ? `${id}-title` : undefined}>{title}</h2>{right && <div className="r">{right}</div>}</div>
    {children}
  </section>;
}
