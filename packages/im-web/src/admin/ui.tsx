import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import {
  Activity, Archive, ArchiveRestore, BellRing, Bot, Check, ChevronRight, CircleCheck, CircleX, Clock, CloudOff, Command, Copy,
  CornerDownLeft, Database, FlaskConical, Ghost, Globe, HardDrive, Hash, History, Inbox, Info, KeyRound, Laptop, LayoutDashboard,
  Lock, LogOut, MessageSquare, Monitor, Moon, Pencil, Plus, Radio, RefreshCw, Search, Send, Server, Shield, ShieldCheck,
  SlidersHorizontal, Smartphone, Sparkles, Sun, Ticket, Trash2, TriangleAlert, Unplug, Upload, UserMinus, WifiOff, X,
  type LucideIcon,
} from 'lucide-react';
import { OtpInput } from '../components/OtpInput';
import { errorMessage, isNotDeployed, isUnreachable } from './api';

const ICONS: Record<string, LucideIcon> = {
  activity: Activity, archive: Archive, 'archive-restore': ArchiveRestore, 'bell-ring': BellRing, bot: Bot, check: Check,
  'chevron-right': ChevronRight, 'circle-check': CircleCheck, 'circle-x': CircleX, clock: Clock, 'cloud-off': CloudOff, command: Command,
  copy: Copy, enter: CornerDownLeft, database: Database, flask: FlaskConical, ghost: Ghost, globe: Globe, 'hard-drive': HardDrive, hash: Hash,
  history: History, inbox: Inbox, info: Info, 'key-round': KeyRound, laptop: Laptop, 'layout-dashboard': LayoutDashboard, lock: Lock,
  'log-out': LogOut, 'message-square': MessageSquare, monitor: Monitor, moon: Moon, pencil: Pencil, plus: Plus, radio: Radio,
  'refresh-cw': RefreshCw, search: Search, send: Send, server: Server, shield: Shield, 'shield-check': ShieldCheck,
  'sliders-horizontal': SlidersHorizontal, smartphone: Smartphone, sparkles: Sparkles, sun: Sun, ticket: Ticket, 'trash-2': Trash2,
  'triangle-alert': TriangleAlert, unplug: Unplug, upload: Upload, 'user-minus': UserMinus, 'wifi-off': WifiOff, x: X,
};

/** Lucide icon sized by CSS tokens (.i / .i.sm / .i.lg), never by a literal. */
export function Icon({ name, size }: { name: string; size?: 'sm' | 'lg' }) {
  const Component = ICONS[name] ?? Info;
  return <Component className={`i${size ? ` ${size}` : ''}`} aria-hidden="true" focusable="false" />;
}

export function Pill({ tone, children, icon }: { tone?: 'ok' | 'warn' | 'danger' | 'info' | 'accent'; children: ReactNode; icon?: string }) {
  return <span className={`pill${tone ? ` ${tone}` : ''}`}>{icon && <Icon name={icon} size="sm" />}{children}</span>;
}

export function Switch({ on, label, onChange, pending, disabled, title }: { on: boolean; label: string; onChange?: (next: boolean) => void; pending?: boolean; disabled?: boolean; title?: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} title={title} disabled={disabled || !onChange}
    className={`sw${on ? ' on' : ''}${pending ? ' pending' : ''}`} onClick={() => onChange?.(!on)} />;
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return <div className="skel" aria-label="Loading" role="status">{Array.from({ length: rows }, (_, index) => <i key={index} />)}</div>;
}

/** The calm state for a card whose endpoint answers 404/501. */
export function NotAvailable({ what }: { what?: string }) {
  return <div className="na" role="note"><Icon name="cloud-off" /><div><b>Not available on this server yet</b>{what ? `${what}: needs a newer Gian-IM server. ` : ''}The rest of the console keeps working.</div></div>;
}

export function LoadError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return <div className="na err" role="alert"><Icon name={isUnreachable(error) ? 'wifi-off' : 'triangle-alert'} /><div><b>{isUnreachable(error) ? 'Can’t reach the server' : 'Couldn’t load this'}</b>{errorMessage(error)}</div>
    {onRetry && <div className="r"><button type="button" className="btn sm" onClick={onRetry}><Icon name="refresh-cw" size="sm" />Retry</button></div>}</div>;
}

export type Resource<T> =
  | { state: 'loading'; data?: T }
  | { state: 'ready'; data: T }
  | { state: 'missing'; data?: undefined }
  | { state: 'error'; error: unknown; data?: T };

/** Loads one endpoint; keeps the last good data as a snapshot on error. */
export function useResource<T>(load: (() => Promise<T>) | null, deps: unknown[]) {
  const [res, setRes] = useState<Resource<T>>({ state: 'loading' });
  const loadRef = useRef(load);
  loadRef.current = load;
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const fn = loadRef.current;
    if (!fn) return;
    const mine = ++seq.current;
    setRes(previous => previous.state === 'ready' ? previous : { state: 'loading', data: previous.data });
    try {
      const data = await fn();
      if (mine === seq.current) setRes({ state: 'ready', data });
    } catch (error) {
      if (mine !== seq.current) return;
      if (isNotDeployed(error)) setRes({ state: 'missing' });
      else setRes(previous => ({ state: 'error', error, data: previous.data }));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { void reload(); }, [reload]);
  const set = useCallback((update: (data: T) => T) => setRes(previous => previous.data === undefined ? previous : { state: 'ready', data: update(previous.data) }), []);
  return { res, reload, set };
}

/** Renders loading / not deployed / error for a resource, else children. */
export function Gate<T>({ res, what, onRetry, rows, children }: { res: Resource<T>; what?: string; onRetry?: () => void; rows?: number; children: (data: T) => ReactNode }) {
  if (res.state === 'missing') return <NotAvailable what={what} />;
  if (res.state === 'error' && res.data === undefined) return <LoadError error={res.error} onRetry={onRetry} />;
  if (res.data === undefined) return <Skeleton rows={rows} />;
  return <>{children(res.data)}</>;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Keeps Tab inside `container`, closes on Escape, restores focus on unmount. */
export function useFocusTrap(container: RefObject<HTMLElement | null>, onEscape: () => void, active = true) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement as HTMLElement | null;
    const node = container.current;
    const first = node?.querySelector<HTMLElement>('[data-autofocus]') ?? node?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); escape.current(); return; }
      if (event.key !== 'Tab' || !container.current) return;
      const items = [...container.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(item => !item.closest('[hidden]'));
      if (!items.length) { event.preventDefault(); return; }
      const index = items.indexOf(document.activeElement as HTMLElement);
      const next = event.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : (index === -1 || index === items.length - 1 ? 0 : index + 1);
      event.preventDefault();
      items[next]!.focus();
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); if (previous?.isConnected) previous.focus(); };
  }, [container, active]);
}

export function Modal({ title, icon, tone = 'danger', onClose, busy, children, labelId }: { title: string; icon: string; tone?: 'danger' | 'accent'; onClose: () => void; busy?: boolean; children: ReactNode; labelId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const fallbackId = useId();
  const id = labelId ?? fallbackId;
  useFocusTrap(ref, () => { if (!busy) onClose(); });
  return <div className="scrim" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby={id} ref={ref}>
      <div className={`mi${tone === 'accent' ? ' accent' : ''}`}><Icon name={icon} size="lg" /></div>
      <h2 id={id}>{title}</h2>
      {children}
    </div>
  </div>;
}

export interface ConfirmRequest {
  title: string;
  icon: string;
  body: ReactNode;
  consequences?: Array<{ icon: string; text: ReactNode }>;
  /** Exact text the owner must type (handle, conversation name or id). */
  confirmText?: string;
  confirmTextLabel?: string;
  /** Show confirmText above the field as a monospace, copyable value (used for ids). */
  confirmTextCopy?: boolean;
  totp?: boolean;
  confirmLabel: string;
  tone?: 'danger' | 'accent';
  onConfirm: (input: { totp: string; text: string }) => Promise<void>;
}

export function ConfirmDialog({ request, onClose }: { request: ConfirmRequest; onClose: () => void }) {
  const [text, setText] = useState('');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const textOk = !request.confirmText || text.trim() === request.confirmText;
  const copy = async () => {
    try { await navigator.clipboard.writeText(request.confirmText ?? ''); setCopied(true); } catch { setCopied(false); }
  };
  const valid = textOk && (!request.totp || totp.length === 6);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true); setError('');
    try { await request.onConfirm({ totp, text: text.trim() }); onClose(); }
    catch (reason) { setError(errorMessage(reason)); setTotp(''); setBusy(false); }
  };
  const tone = request.tone ?? 'danger';
  return <Modal title={request.title} icon={request.icon} tone={tone} onClose={onClose} busy={busy}>
    <p>{request.body}</p>
    {request.consequences && <div className="conseq">{request.consequences.map((item, index) => <div key={index}><Icon name={item.icon} size="sm" /><span>{item.text}</span></div>)}</div>}
    <form onSubmit={submit}>
      {request.confirmText !== undefined && request.confirmTextCopy && <div className="code sm"><span className="v" data-testid="confirm-value">{request.confirmText}</span>
        <div className="r"><button type="button" className="btn ghost sm" onClick={() => void copy()} disabled={busy}><Icon name={copied ? 'check' : 'copy'} size="sm" />{copied ? 'Copied' : 'Copy'}</button></div></div>}
      {request.confirmText !== undefined && <label className="fl">{request.confirmTextLabel ?? 'Type the name to confirm'}
        <span className="field box"><input className={request.confirmTextCopy ? 'mono' : undefined} value={text} onChange={event => setText(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} placeholder={request.confirmText} />{textOk && text && <Pill tone="ok" icon="check">Match</Pill>}</span></label>}
      {request.totp && <OtpInput value={totp} onChange={setTotp} disabled={busy} autoFocus={false} label="Authenticator code" />}
      {error && <div className="callout danger" role="alert"><Icon name="triangle-alert" /><div>{error}</div></div>}
      <div className="acts">
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy} data-autofocus>Cancel</button>
        <button type="submit" className={`btn ${tone === 'danger' ? 'danger solid' : 'primary'}`} disabled={!valid || busy}>{busy ? 'Working…' : request.confirmLabel}</button>
      </div>
    </form>
  </Modal>;
}

export function PageHead({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return <header className="phead"><div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>{actions && <div className="acts">{actions}</div>}</header>;
}
