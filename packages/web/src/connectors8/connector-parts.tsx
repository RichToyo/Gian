import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  Activity, Bell, Check, Code2, Copy, Database, Eye, EyeOff, Globe, ListChecks, LoaderCircle, Mail, MessagesSquare, Monitor,
  MousePointer2, Plug, Sparkles, Terminal, Webhook, Wrench,
} from 'lucide-react';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, Chip, IconButton, cx, type Tone } from '../ui/index.js';
import type { ConnectorEntry, ConnectorHealth, HealthState } from './connectors-adapter.js';

type T = ReturnType<typeof useT>;

export const say = (t: T, key: string, values: Record<string, string | number> = {}): string =>
  t(key).replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));

export const errorWords = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

/** "2 min ago", from less than a minute on in seconds. */
export function agoWords(at: number, now: number, t: T): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 5) return t('conn8.ago.now');
  const [n, unit] = seconds < 60 ? [seconds, 's'] : seconds < 3600 ? [Math.floor(seconds / 60), 'min']
    : seconds < 86_400 ? [Math.floor(seconds / 3600), 'h'] : [Math.floor(seconds / 86_400), 'd'];
  return say(t, `conn8.ago.${unit}`, { n });
}

/** The time of an event; the day too when it is not today. */
export function timeWords(at: number, now: number): string {
  const date = new Date(at);
  const today = date.toDateString() === new Date(now).toDateString();
  return today ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// ── Icons ──

const OWN_ICONS: Record<string, typeof Plug> = { builtin: Sparkles, browser: MousePointer2, computer: Monitor };
/** What an owner can pick. The names are stored, so they stay. */
export const ICONS: Record<string, typeof Plug> = {
  webhook: Webhook, plug: Plug, chat: MessagesSquare, bell: Bell, mail: Mail, pulse: Activity,
  list: ListChecks, db: Database, code: Code2, terminal: Terminal, globe: Globe, wrench: Wrench,
};
export const usualIcon = (caps: ConnectorEntry['caps']): string => (caps.inbound && !caps.mcp ? 'webhook' : 'plug');

export function EntryIcon({ entry, size = 'md' }: { entry: ConnectorEntry; size?: 'md' | 'lg' }) {
  const Icon = (entry.group === 'builtin' ? OWN_ICONS : ICONS)[entry.icon] ?? ICONS[usualIcon(entry.caps)]!;
  return <span className={cx('c8-icon', size)} data-icon={entry.icon || undefined} aria-hidden><Icon /></span>;
}

export function IconPicker({ value, usual, onPick }: { value: string; usual: string; onPick: (icon: string) => void }) {
  const t = useT();
  const picked = ICONS[value] ? value : usual;
  return (
    <div className="c8-icons" role="radiogroup" aria-label={t('conn8.add.icon')}>
      {Object.entries(ICONS).map(([name, Icon]) => (
        <label key={name} className="c8-icon-pick" title={t(`conn8.icon.${name}`)}>
          <input type="radio" name="conn8-icon" value={name} checked={picked === name} aria-label={t(`conn8.icon.${name}`)}
                 data-testid={`conn8-icon-${name}`} onChange={() => onPick(name)} />
          <Icon aria-hidden />
        </label>
      ))}
    </div>
  );
}

/** What it does, in words. */
export function CapChips({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  return (
    <span className="c8-chips">
      {entry.group === 'builtin' && <Chip tone="neutral" data-cap="builtin">{t('conn8.cap.builtin')}</Chip>}
      {entry.caps.inbound && <Chip tone="info" data-cap="inbound">{t('conn8.cap.inbound')}</Chip>}
      {entry.caps.mcp && <Chip tone="accent" data-cap="mcp">{t('conn8.cap.mcp')}</Chip>}
    </span>
  );
}

// ── Health ──

const HEALTH_TONE: Record<HealthState, Tone> = {
  alive: 'success', found: 'neutral', unreachable: 'danger', misconfigured: 'warning', checking: 'accent', disabled: 'neutral', unchecked: 'neutral',
};

export function HealthChip({ health }: { health: ConnectorHealth }) {
  const t = useT();
  const checking = health.state === 'checking';
  return (
    <Chip tone={HEALTH_TONE[health.state]} dot={!checking} className="c8-health" data-health={health.state} data-testid="health-pill"
          icon={checking ? <LoaderCircle className="c8-spin" /> : undefined}>
      {t(`conn8.health.${health.state}`)}
    </Chip>
  );
}

const REASONS = new Set(['not_found', 'no_start', 'exited', 'timeout', 'refused', 'no_host', 'certificate', 'no_connection', 'not_mcp', 'version', 'tools']);

/** Why it does not work and what to do. Without a code, what the Host said. */
export function healthReason(health: ConnectorHealth, t: T): string | null {
  const { state, reason, detail, exitCode, httpStatus } = health;
  if (state !== 'unreachable' && state !== 'misconfigured') return null;
  if (reason === 'http_status') return say(t, httpStatus === 401 || httpStatus === 403 ? 'conn8.why.signIn' : 'conn8.why.http_status', { n: httpStatus ?? '' });
  if (reason === 'exited' && exitCode !== undefined) return say(t, 'conn8.why.exitedWith', { n: exitCode });
  if (reason && REASONS.has(reason)) return t(`conn8.why.${reason}`);
  return detail || t('conn8.why.unknown');
}

// ── Copying ──

/** Copies, and says so for a moment. */
export function useCopy(): [boolean, (text: string) => void] {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = (text: string) => {
    const written = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error());
    void written.then(() => {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 2000);
    }, () => toast({ kind: 'error', message: t('conn8.copy.failed') }));
  };
  return [copied, copy];
}

export function CopyButton({ text, label, testId }: { text: string; label: string; testId?: string }) {
  const t = useT();
  const [copied, copy] = useCopy();
  return (
    <Button size="sm" icon={copied ? <Check /> : <Copy />} aria-label={copied ? t('conn8.copied') : label} data-testid={testId} onClick={() => copy(text)}>
      <span aria-live="polite">{t(copied ? 'conn8.copied' : 'conn8.copy')}</span>
    </Button>
  );
}

/** Something to paste, whole and in one piece. */
export function CodeBlock({ text, label, testId }: { text: string; label: string; testId?: string }) {
  const t = useT();
  return (
    <div className="c8-code">
      <pre tabIndex={0} role="group" aria-label={label} data-testid={testId}>{text}</pre>
      <CopyButton text={text} label={say(t, 'conn8.copyWhat', { what: label })} testId={testId && `${testId}-copy`} />
    </div>
  );
}

/** A new token: covered until somebody wants to see it, and nowhere else. */
export function TokenField({ token, label, testId }: { token: string; label: string; testId?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <span className="c8-token">
      <code data-testid={testId} aria-label={label}>{open ? token : `${token.slice(0, 4)}${'•'.repeat(16)}`}</code>
      <IconButton size="sm" label={t(open ? 'conn8.token.hide' : 'conn8.token.show')} aria-pressed={open} icon={open ? <EyeOff size={14} /> : <Eye size={14} />}
                  data-testid={testId && `${testId}-show`} onClick={() => setOpen(!open)} />
      <CopyButton text={token} label={say(t, 'conn8.copyWhat', { what: label })} testId={testId && `${testId}-copy`} />
    </span>
  );
}

// ── A field ──

/** Its name, the control, and under it what is wrong or what it is for. */
export function Field({ label, hint, error, children }: {
  label: string; hint?: ReactNode; error?: string | null;
  children: (control: { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string }) => ReactNode;
}) {
  const id = useId();
  const note = error || hint ? { 'aria-describedby': `${id}-note` } : {};
  return (
    <div className="field8">
      <label className="cap8" htmlFor={id}>{label}</label>
      {children({ id, ...note, ...(error ? { 'aria-invalid': true } : {}) })}
      {error ? <span className="c8-field-error" id={`${id}-note`} role="alert" data-testid="conn8-add-error">{error}</span>
        : hint && <span className="hint8" id={`${id}-note`}>{hint}</span>}
    </div>
  );
}
