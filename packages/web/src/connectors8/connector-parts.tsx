import { useEffect, useRef, useState } from 'react';
import {
  Activity, Bell, Check, Code2, Copy, Database, Eye, EyeOff, Globe, ListChecks, Mail, MessagesSquare, Monitor,
  MousePointer2, Plug, Sparkles, Terminal, Webhook, Wrench,
} from 'lucide-react';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, IconButton, Status, type StatusState, tip } from '../ui/index.js';
import type { ConnectorEntry, ConnectorHealth, HealthState } from './connectors-adapter.js';

type T = ReturnType<typeof useT>;

export const say = (t: T, key: string, values: Record<string, string | number> = {}): string =>
  t(key).replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));

export const errorWords = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

/** Why a connector couldn't be changed: a Keychain that didn't answer in plain words, anything else as the Host said it. */
export const changeWords = (failure: unknown, t: T): string => (/\bsecret unavailable\b/.test(errorWords(failure)) ? t('conn8.why.secret_unavailable') : errorWords(failure));

/** "2 min ago", from less than a minute on in seconds. */
export function agoWords(at: number, now: number, t: T): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 5) return t('conn8.ago.now');
  const [n, unit] = seconds < 60 ? [seconds, 's'] : seconds < 3600 ? [Math.floor(seconds / 60), 'min']
    : seconds < 86_400 ? [Math.floor(seconds / 3600), 'h'] : [Math.floor(seconds / 86_400), 'd'];
  return say(t, `conn8.ago.${unit}`, { n });
}

// ── Icons ──

const OWN_ICONS: Record<string, typeof Plug> = { builtin: Sparkles, browser: MousePointer2, computer: Monitor };
/** What an owner can pick. The names are stored, so they stay. */
export const ICONS: Record<string, typeof Plug> = {
  webhook: Webhook, plug: Plug, chat: MessagesSquare, bell: Bell, mail: Mail, pulse: Activity,
  list: ListChecks, db: Database, code: Code2, terminal: Terminal, globe: Globe, wrench: Wrench,
};
export const usualIcon = (caps: ConnectorEntry['caps']): string => (caps.inbound && !caps.mcp ? 'webhook' : 'plug');

/** As large as the place it stands in makes it. */
export function EntryIcon({ entry }: { entry: ConnectorEntry }) {
  const Icon = (entry.group === 'builtin' ? OWN_ICONS : ICONS)[entry.icon] ?? ICONS[usualIcon(entry.caps)]!;
  return <Icon data-icon={entry.icon || undefined} aria-hidden />;
}

export function IconPicker({ value, usual, onPick }: { value: string; usual: string; onPick: (icon: string) => void }) {
  const t = useT();
  const picked = ICONS[value] ? value : usual;
  return (
    <div className="conn-icons" role="radiogroup" aria-label={t('conn8.add.icon')}>
      {Object.entries(ICONS).map(([name, Icon]) => (
        <label key={name} className="conn-icon-pick" {...tip(t(`conn8.icon.${name}`))}>
          <input type="radio" name="conn8-icon" value={name} checked={picked === name} aria-label={t(`conn8.icon.${name}`)}
                 data-testid={`conn8-icon-${name}`} onChange={() => onPick(name)} />
          <Icon aria-hidden />
        </label>
      ))}
    </div>
  );
}

/** Tools of which only the names are known. */
export const ToolNames = ({ names, testId }: { names: readonly string[]; testId?: string }) => (
  <div className="conn-tools" data-testid={testId}>{names.map(name => <code key={name}>{name}</code>)}</div>
);

// ── Health ──

const HEALTH: Record<HealthState, StatusState> = {
  alive: 'ready', found: 'off', unreachable: 'failed', misconfigured: 'setup', checking: 'busy', disabled: 'off', unchecked: 'off',
};

export function HealthStatus({ health, as = 'word' }: { health: ConnectorHealth; as?: 'chip' | 'word' | 'dot' }) {
  const t = useT();
  return <Status state={HEALTH[health.state]} as={as} data-health={health.state} data-testid="health-pill">{t(`conn8.health.${health.state}`)}</Status>;
}

const REASONS = new Set(['not_found', 'no_start', 'secret_unavailable', 'exited', 'timeout', 'refused', 'no_host', 'certificate', 'no_connection', 'not_mcp', 'version', 'tools']);

/** What to say when a server wants a sign-in: this Host sends no headers
 *  (`none`), none is set, or the ones that are set didn't do. */
export type SignIn = 'none' | 'add' | 'check';
export const signIn = ({ mcp }: ConnectorEntry, headers: boolean): SignIn =>
  (!headers ? 'none' : Object.keys(mcp?.headers ?? {}).length + (mcp?.secretHeaders ?? []).length > 0 ? 'check' : 'add');
const SIGN_IN: Record<SignIn, string> = { none: 'conn8.why.signIn', add: 'conn8.why.signInAdd', check: 'conn8.why.signInCheck' };

/** Why it does not work and what to do. Without a code, what the Host said. */
export function healthReason(health: ConnectorHealth, t: T, sign: SignIn = 'none'): string | null {
  const { state, reason, detail, exitCode, httpStatus } = health;
  if (state !== 'unreachable' && state !== 'misconfigured') return null;
  if (reason === 'http_status') return say(t, httpStatus === 401 || httpStatus === 403 ? SIGN_IN[sign] : 'conn8.why.http_status', { n: httpStatus ?? '' });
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
    <div className="conn-code">
      <pre className="ui-code" tabIndex={0} role="group" aria-label={label} data-testid={testId}>{text}</pre>
      <CopyButton text={text} label={say(t, 'conn8.copyWhat', { what: label })} testId={testId && `${testId}-copy`} />
    </div>
  );
}

/** A new token: covered until somebody wants to see it, and nowhere else. */
export function TokenField({ token, label, testId }: { token: string; label: string; testId?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <span className="conn-token">
      <code data-testid={testId} aria-label={label}>{open ? token : `${token.slice(0, 4)}${'•'.repeat(16)}`}</code>
      <IconButton size="sm" label={t(open ? 'conn8.token.hide' : 'conn8.token.show')} aria-pressed={open} icon={open ? <EyeOff size={14} /> : <Eye size={14} />}
                  data-testid={testId && `${testId}-show`} onClick={() => setOpen(!open)} />
      <CopyButton text={token} label={say(t, 'conn8.copyWhat', { what: label })} testId={testId && `${testId}-copy`} />
    </span>
  );
}
