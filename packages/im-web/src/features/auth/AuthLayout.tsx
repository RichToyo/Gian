import type { ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';

/** Hearth auth card shared by sign-in, TOTP re-bind and first-time setup. */
export function AuthLayout({ title, sub, children, wide = false }: { title: string; sub?: ReactNode; children: ReactNode; wide?: boolean }) {
  return <main className="auth"><div className={`auth-card${wide ? ' wide' : ''}`}>
    <span className="mark" aria-hidden="true">G</span>
    <div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>
    {children}
  </div></main>;
}

export function AuthNotice({ children, tone = 'danger' }: { children: ReactNode; tone?: 'danger' | 'warn' }) {
  return <div role="alert" className={`callout ${tone}`}><TriangleAlert className="i" aria-hidden="true" /><div>{children}</div></div>;
}
