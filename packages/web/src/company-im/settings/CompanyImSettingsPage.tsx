/**
 * Settings › Company IM (Rev 6, M10; v0.8.2 WS-3c re-skin on the WS-2
 * primitives): enrollment, connection, bots on company IM, "Who can see
 * what" as a disclosure, and leaving in a danger zone last (audit S-15).
 * Reads and writes only through the company IM adapter hooks.
 *
 * States (design-v1 `7-settings--im*`): disabled (R6-D1), not enrolled,
 * enroll form with the as-you-type address check (R6-D4), enrolling, code
 * recovery (expired / invalid / used), unreachable (R6-D3), enrolled with
 * every connection state, Access ended (R6-D9), Remove this Mac.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Bot, Building2, ChevronRight, CircleAlert, Eye, EyeOff, History, KeyRound, LoaderCircle, Lock, MessageSquareText, RefreshCw, Users, WifiOff,
} from 'lucide-react';
import { Button, Card, Chip, Row as UiRow, Section, type Tone } from '../../ui/index.js';
import { useBots } from '../../bots/bots-store.js';
import {
  ACCESS_ENDED_TITLE, CONNECTION_LABEL, IM_UNAVAILABLE_MESSAGE, checkServerAddress, failureMessage,
  useImAction, useImBots, useImStatus, type ImBackfillResult, type ImBotSync, type ImEnrolledStatus, type ImFailure,
} from '../index.js';
import { CODE_ERRORS, WHO_CAN_SEE_WHAT, hostOf } from './copy.js';
import { PublishBotsDialog, RemoveMacDialog, publishFailureText, type LocalBotRef } from './CompanyImDialogs.js';
import { companyBotName } from './deleted-bots.js';
import './company-im-settings.css';

const VIS_ICONS: Record<string, ReactNode> = {
  building: <Building2 />, users: <Users />, bot: <Bot />, eye: <Eye />, lock: <Lock />, history: <History />,
  message: <MessageSquareText />, key: <KeyRound />,
};

/** "Who can see what" (S-15): one closed disclosure, so it no longer fills the page. */
export function WhoCanSeeWhat({ defaultOpen = false }: { defaultOpen?: boolean }) {
  return (
    <Card className="coim-disclosure-card">
      <details className="coim-disclosure" data-testid="coim-visibility" open={defaultOpen || undefined}>
        <summary className="coim-disclosure-summary">
          <ChevronRight className="coim-disclosure-chevron" aria-hidden />
          <span className="coim-disclosure-text">
            <b>Who can see what</b>
            <span>What colleagues on the server see, and what stays on this Mac.</span>
          </span>
        </summary>
        <ul className="coim-vis">
          {WHO_CAN_SEE_WHAT.map(line => (
            <li key={line.lead}><span className="coim-vis-ic" aria-hidden>{VIS_ICONS[line.icon]}</span>
              <span><b>{line.lead}</b>{line.rest}</span></li>
          ))}
        </ul>
      </details>
    </Card>
  );
}

/** A grouped row (the WS-2 Row primitive): title + hint left, value or control right. */
function Row({ title, hint, children, testId }: { title: ReactNode; hint?: ReactNode; children?: ReactNode; testId?: string }) {
  return <UiRow className="coim-row" data-testid={testId} label={title} help={hint} control={children} />;
}

const PILL_TONE: Record<'ok' | 'off' | 'fail' | 'warn' | 'busy', Tone> = {
  ok: 'success', off: 'neutral', fail: 'danger', warn: 'warning', busy: 'accent',
};

function Pill({ tone, children }: { tone: 'ok' | 'off' | 'fail' | 'warn' | 'busy'; children: ReactNode }) {
  return <Chip tone={PILL_TONE[tone]} dot className="coim-pill" data-tone={tone}>{children}</Chip>;
}

function Banner({ icon, title, children }: { icon: ReactNode; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="coim-banner" role="alert" data-testid="coim-banner">
      <span className="coim-banner-ic" aria-hidden>{icon}</span>
      <div><b>{title}</b>{children}</div>
    </div>
  );
}

/** Local bots by id, for names; a published bot deleted here has no local entry. */
export function useLocalBotRefs(): LocalBotRef[] {
  const bots = useBots();
  return useMemo(() => (bots ?? []).map(bot => ({ id: bot.id, name: bot.name })), [bots]);
}

export function CompanyImSettingsPage({ defaultDeviceLabel = 'My Mac' }: { defaultDeviceLabel?: string }) {
  const status = useImStatus();
  const [formOpen, setFormOpen] = useState(false);
  const value = status.data;

  if (!value) {
    return (
      <div className="coim" data-testid="coim-page" data-state={status.error ? 'error' : 'loading'}>
        {status.error
          ? <Banner icon={<WifiOff />} title="Company IM status isn’t available.">
              <div>{IM_UNAVAILABLE_MESSAGE}</div>
              <div className="coim-actions"><Button size="sm" onClick={status.reload}>Try again</Button></div>
            </Banner>
          : <div className="coim-loading"><LoaderCircle className="spin" aria-hidden />Loading…</div>}
        <Section className="coim-disclosure-section"><WhoCanSeeWhat /></Section>
      </div>
    );
  }
  if (value.state === 'enrolled') return <EnrolledView status={value} onRetry={status.reload} />;
  if (value.state === 'unenrolled' && formOpen) {
    return <EnrollForm defaultDeviceLabel={defaultDeviceLabel} onCancel={() => setFormOpen(false)} onDone={() => setFormOpen(false)} />;
  }
  const disabled = value.state === 'disabled';
  return (
    <div className="coim" data-testid="coim-page" data-state={value.state}>
      <Section title="This Mac">
        <Card>
          <Row title="Status" hint={disabled ? 'Not available in this build.' : 'Not enrolled in a company IM server.'} testId="coim-status">
            <Pill tone="off">{disabled ? 'Not available' : 'Off'}</Pill>
          </Row>
          <Row title="Enroll this Mac" hint="Your server admin gives you the server address and a one-time enrollment code.">
            <Button variant="primary" size="sm" disabled={disabled} data-testid="coim-setup"
                    title={disabled ? 'Not available in this build' : undefined} onClick={() => setFormOpen(true)}>Set up…</Button>
          </Row>
        </Card>
      </Section>
      <Section className="coim-disclosure-section"><WhoCanSeeWhat /></Section>
    </div>
  );
}

function EnrollForm({ defaultDeviceLabel, onCancel, onDone }: { defaultDeviceLabel: string; onCancel: () => void; onDone: () => void }) {
  const [address, setAddress] = useState('');
  const [touched, setTouched] = useState(false);
  const [code, setCode] = useState('');
  const [reveal, setReveal] = useState(false);
  const [label, setLabel] = useState(defaultDeviceLabel);
  const [failure, setFailure] = useState<ImFailure | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const enroll = useImAction((api, input: { server_url: string; enrollment_code: string; device_label: string }) => api.enroll(input));
  const check = checkServerAddress(address);
  const busy = enroll.pending;
  const addressError = touched && !check.ok && check.reason !== 'empty' ? check.message : null;
  const codeError = failure && CODE_ERRORS[failure.code] ? CODE_ERRORS[failure.code] : null;
  const ready = check.ok && code.trim().length > 0 && label.trim().length > 0 && !busy;

  useEffect(() => { if (codeError) codeRef.current?.focus(); }, [codeError]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!check.ok || !ready) return;
    setFailure(null);
    const result = await enroll.call({ server_url: check.origin, enrollment_code: code.trim(), device_label: label.trim() });
    // The code is transient: it leaves the field on every submit.
    setCode('');
    setReveal(false);
    if (result.ok) onDone(); else setFailure(result.error);
  }

  const host = check.ok ? hostOf(check.origin) : 'the server';
  const otherError = failure && !codeError ? failure : null;
  return (
    <div className="coim" data-testid="coim-page" data-state={busy ? 'enrolling' : codeError ? 'code' : otherError ? 'error' : 'form'}>
      {otherError && (
        otherError.code === 'IM_UNAVAILABLE'
          ? <Banner icon={<WifiOff />} title={`Couldn’t reach ${host}, or setup didn’t finish.`}>
              <div>Nothing was saved on this Mac. Check the address and your network, then try again.</div>
            </Banner>
          : <Banner icon={<CircleAlert />} title={failureMessage(otherError)} />
      )}
      <Section title="Enroll this Mac">
      <form className="ui-card ui-card-padded coim-form" onSubmit={event => { void submit(event); }} data-testid="coim-form" noValidate>
        <label className={`coim-field${addressError ? ' err' : ''}`}>
          <span className="coim-field-l"><b>Server address</b><span>From your admin, like https://im.example.com</span></span>
          <input className="input mono" value={address} readOnly={busy} placeholder="https://" spellCheck={false} autoComplete="off"
                 aria-invalid={Boolean(addressError)} data-testid="coim-address"
                 onChange={event => { setAddress(event.target.value); setTouched(true); }} />
          {addressError && <span className="coim-field-e" role="alert" data-testid="coim-address-error"><CircleAlert aria-hidden />{addressError}</span>}
        </label>
        <label className={`coim-field${codeError ? ' err' : ''}`}>
          <span className="coim-field-l"><b>Enrollment code</b><span>One-time code from your admin</span></span>
          <span className="coim-secret">
            <input ref={codeRef} className="input mono" type={reveal ? 'text' : 'password'} value={code} readOnly={busy}
                   placeholder={codeError ? 'Paste a fresh code' : ''} autoComplete="off" spellCheck={false}
                   aria-invalid={Boolean(codeError)} data-testid="coim-code" onChange={event => setCode(event.target.value)} />
            <button type="button" className="coim-eye" aria-label={reveal ? 'Hide code' : 'Show code'} disabled={busy}
                    onClick={() => setReveal(value => !value)}>{reveal ? <EyeOff aria-hidden /> : <Eye aria-hidden />}</button>
          </span>
          {codeError && <span className="coim-field-e" role="alert" data-testid="coim-code-error"><CircleAlert aria-hidden />{codeError}</span>}
        </label>
        <label className="coim-field">
          <span className="coim-field-l"><b>Device label</b><span>How colleagues see this Mac</span></span>
          <input className="input" value={label} readOnly={busy} maxLength={128} data-testid="coim-label" onChange={event => setLabel(event.target.value)} />
        </label>
        <div className="coim-formfoot">
          <span className="coim-muted">{busy
            ? <><LoaderCircle className="spin" aria-hidden />Checking the code with {host}…</>
            : 'By enrolling you agree to “Who can see what” below.'}</span>
          <Button size="sm" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" size="sm" disabled={!ready} data-testid="coim-enroll">{busy ? 'Enrolling…' : 'Agree and enroll'}</Button>
        </div>
      </form>
      </Section>
      <Section className="coim-disclosure-section"><WhoCanSeeWhat defaultOpen /></Section>
    </div>
  );
}

function connectionPill(status: ImEnrolledStatus) {
  const state = status.connectionState;
  const tone = state === 'connected' ? 'ok' : state === 'auth_failed' ? 'fail' : state === 'disconnected' ? 'off' : 'busy';
  return <Pill tone={tone}>{CONNECTION_LABEL[state]}</Pill>;
}
const CONNECTION_HINT: Record<ImEnrolledStatus['connectionState'], string> = {
  connected: 'Synced just now.',
  connecting: 'Connecting to the server…',
  syncing: 'Catching up on rooms you’re in…',
  reconnecting: 'Lost the connection. Reconnecting…',
  disconnected: 'Paused on this Mac. Your identity, bots and pending removals stay.',
  auth_failed: 'The server refused this device. Nothing is sent or received.',
};

function EnrolledView({ status, onRetry }: { status: ImEnrolledStatus; onRetry: () => void }) {
  const host = hostOf(status.server_url);
  const bots = useImBots();
  const local = useLocalBotRefs();
  const [publishing, setPublishing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const disconnect = useImAction(api => api.disconnect());
  const reconnect = useImAction(api => api.reconnect());
  const reconcile = useImAction((api, ids: string[]) => api.reconcileBots(ids));
  const retryPublish = useImAction((api, ids: string[]) => api.publishBots(ids));
  const revoked = status.connectionState === 'auth_failed';
  const list = bots.data?.bots ?? [];
  const nameOf = (id: string) => local.find(bot => bot.id === id)?.name;
  const labelOf = (bot: ImBotSync) => companyBotName(bot.local_bot_id, bot.display_name, nameOf(bot.local_bot_id));
  const published = list.filter(bot => bot.sync_state === 'active');
  const localOnly = list.filter(bot => bot.sync_state === 'unpublished');
  const refused = localOnly.filter(bot => bot.failure);
  const unsure = list.filter(bot => ['publishing', 'unsynced', 'ambiguous'].includes(bot.sync_state));
  const failedRemovals = list.filter(bot => bot.sync_state === 'pending_offboard');
  const initial = status.member.display_name.trim().charAt(0).toUpperCase() || '?';

  return (
    <div className="coim" data-testid="coim-page" data-state={revoked ? 'revoked' : 'enrolled'} data-connection={status.connectionState}>
      {revoked && (
        <Banner icon={<CircleAlert />} title={`${host} ended this Mac’s access.`}>
          <div>This device was revoked or your account was offboarded. Your bots stopped replying in company rooms. Local IM and bots keep working.</div>
          <div className="coim-actions">
            <Button size="sm" icon={<RefreshCw />} onClick={onRetry} data-testid="coim-retry">Try again</Button>
            <Button variant="danger-soft" size="sm" onClick={() => setRemoving(true)} data-testid="coim-remove-revoked">Remove from this Mac…</Button>
          </div>
        </Banner>
      )}
      <Section title="Enrolled">
        <Card>
          <Row title="Server" hint="One server is one company."><span className="coim-code">{status.server_url}</span></Row>
          <Row title="You on this server" hint="From the company directory. Separate from your local profile." testId="coim-me">
            <span className="coim-me"><span className="av-mono coim-av" aria-hidden>{initial}</span><b>{status.member.display_name}</b>
              <span className="coim-muted">@{status.member.handle}</span></span>
          </Row>
          <Row title="This device" hint="The label colleagues see for this Mac."><b className="coim-value">{status.device_label}</b></Row>
          <Row title="Connection" hint={CONNECTION_HINT[status.connectionState]} testId="coim-connection">{connectionPill(status)}</Row>
        </Card>
      </Section>

      {!revoked && (
        <Section title="Bots on company IM" data-testid="coim-bots">
          <Card>
            <Row title="Published bots" hint={bots.error ? failureMessage(bots.error)
              : `${published.length} published · ${localOnly.length} local only. Each bot’s Gear sheet shows its status.`}>
              <Button size="sm" disabled={!bots.data || localOnly.length === 0}
                      onClick={() => setPublishing(true)} data-testid="coim-publish">Publish bots…</Button>
            </Row>
            {published.map(bot => (
              <PublishedBotRow key={bot.local_bot_id} bot={bot} name={labelOf(bot)} />
            ))}
            {refused.map(bot => (
              <BotStateRow key={bot.local_bot_id} bot={bot} name={labelOf(bot)} host={host} pending={retryPublish.pending}
                           onRun={() => void retryPublish.call([bot.local_bot_id])} />
            ))}
            {unsure.map(bot => (
              <BotStateRow key={bot.local_bot_id} bot={bot} name={labelOf(bot)} host={host} pending={reconcile.pending}
                           onRun={() => void reconcile.call([bot.local_bot_id])} />
            ))}
            {failedRemovals.map(bot => (
              <BotStateRow key={bot.local_bot_id} bot={bot} name={labelOf(bot)} host={host} pending={reconcile.pending}
                           onRun={() => void reconcile.call([bot.local_bot_id])} />
            ))}
          </Card>
          {(reconcile.error ?? retryPublish.error) && <p className="coim-error" role="alert">{failureMessage((reconcile.error ?? retryPublish.error)!)}</p>}
        </Section>
      )}

      <Section className="coim-disclosure-section"><WhoCanSeeWhat /></Section>

      {/* The danger zone, last (S-15): pause, resume or leave the server. */}
      <Section title="Leave" className="coim-danger" data-testid="coim-danger-zone">
        <Card>
          {!revoked && (
            status.connectionState === 'disconnected' ? (
              <Row title="Reconnect" hint="Resume company IM on this Mac and sync any queued offline messages.">
                <Button variant="primary" size="sm" disabled={reconnect.pending}
                        onClick={() => void reconnect.call()} data-testid="coim-reconnect">
                  {reconnect.pending ? 'Reconnecting…' : 'Reconnect'}
                </Button>
              </Row>
            ) : (
              <Row title="Disconnect" hint="Pause company IM on this Mac. Your identity, bots and pending removals stay.">
                <Button size="sm" disabled={disconnect.pending}
                        onClick={() => void disconnect.call()} data-testid="coim-disconnect">
                  Disconnect
                </Button>
              </Row>
            )
          )}
          <Row title="Remove this Mac" hint="Removes your published bots from the server, then clears this Mac’s key and company data.">
            <Button variant="danger-soft" size="sm" onClick={() => setRemoving(true)} data-testid="coim-remove">Remove…</Button>
          </Row>
        </Card>
        {(disconnect.error ?? reconnect.error) && <p className="coim-error" role="alert">{failureMessage((disconnect.error ?? reconnect.error)!)}</p>}
      </Section>
      {publishing && <PublishBotsDialog host={host} bots={localOnly} local={local} onClose={() => setPublishing(false)} />}
      {removing && <RemoveMacDialog host={host} published={[...published, ...unsure].map(labelOf)}
                                    onClose={() => setRemoving(false)} />}
    </div>
  );
}

function PublishedBotRow({ bot, name }: { bot: ImBotSync; name: string }) {
  const [conversationId, setConversationId] = useState<string | null>(bot.dm_conversation_id ?? null);
  const [syncError, setSyncError] = useState<ImFailure | null>(null);
  const [backfillResult, setBackfillResult] = useState<ImBackfillResult | null>(null);
  const [backfillError, setBackfillError] = useState<ImFailure | null>(null);
  const toggleDmSync = useImAction((api, enabled: boolean) => api.setBotDmSync(bot.local_bot_id, enabled));
  const backfill = useImAction((api, cid: string) => api.backfillConversation(cid));

  useEffect(() => {
    if (bot.dm_conversation_id) setConversationId(bot.dm_conversation_id);
  }, [bot.dm_conversation_id]);

  const enabled = Boolean(bot.dm_sync_enabled);
  const effectiveConvId = bot.dm_conversation_id ?? conversationId;

  async function onToggle(next: boolean) {
    setSyncError(null);
    setBackfillError(null);
    setBackfillResult(null);
    const result = await toggleDmSync.call(next);
    if (!result.ok) {
      setSyncError(result.error);
      return;
    }
    if (result.value.conversation_id) setConversationId(result.value.conversation_id);
  }

  async function onBackfill() {
    if (!effectiveConvId) return;
    setBackfillError(null);
    setBackfillResult(null);
    const result = await backfill.call(effectiveConvId);
    if (!result.ok) {
      setBackfillError(result.error);
      return;
    }
    setBackfillResult(result.value);
  }

  return (
    <Row
      testId={`coim-published-bot-${bot.local_bot_id}`}
      title={<span className="coim-botname">{name}<Pill tone="ok">Published</Pill></span>}
      hint={
        <>
          <span>{enabled ? 'Private DM sync to Remote Web is on.' : 'Private DM stays local on this Mac.'}</span>
          {syncError && <div className="coim-error" role="alert" data-testid={`coim-dmsync-error-${bot.local_bot_id}`}>{failureMessage(syncError)}</div>}
          {backfillError && <div className="coim-error" role="alert" data-testid={`coim-backfill-error-${bot.local_bot_id}`}>{failureMessage(backfillError)}</div>}
          {backfillResult && (
            <div className="coim-dmsync-status" data-testid={`coim-backfill-result-${bot.local_bot_id}`}>
              {backfillResult.unsupported
                ? 'This server does not support history backfill yet.'
                : `Imported ${backfillResult.imported}, existing ${backfillResult.existing}, skipped ${backfillResult.skipped}.`}
            </div>
          )}
        </>
      }
    >
      <div className="coim-dmsync-controls">
        <label className="coim-dmsync-toggle">
          <input
            type="checkbox"
            role="switch"
            className="coim-switch"
            checked={enabled}
            disabled={toggleDmSync.pending}
            aria-label={`Sync private DM to Remote Web for ${name}`}
            data-testid={`coim-dmsync-toggle-${bot.local_bot_id}`}
            onChange={event => { void onToggle(event.target.checked); }}
          />
          <span>Sync private DM to Remote Web</span>
        </label>
        {enabled && (
          <Button
            size="sm"
            icon={backfill.pending ? <LoaderCircle className="spin" /> : <History />}
            disabled={backfill.pending || toggleDmSync.pending || !effectiveConvId}
            data-testid={`coim-backfill-${bot.local_bot_id}`}
            onClick={() => { void onBackfill(); }}
          >
            {backfill.pending ? 'Backfilling…' : 'Backfill history'}
          </Button>
        )}
      </div>
    </Row>
  );
}

function BotStateRow({ bot, name, host, pending, onRun }: {
  bot: ImBotSync; name: string; host: string; pending: boolean; onRun: () => void;
}) {
  const removal = bot.sync_state === 'pending_offboard';
  // A definitive refusal (R6-X1) stays local with Retry; never shown as "Needs reconcile".
  const refused = bot.sync_state === 'unpublished' && bot.failure ? bot.failure : null;
  const kind = removal ? 'removal' : refused ? 'refused' : 'reconcile';
  return (
    <Row testId={kind === 'removal' ? 'coim-removal-failed' : kind === 'refused' ? 'coim-publish-failed' : 'coim-needs-reconcile'}
         title={<span className="coim-botname">{name}<Pill tone={kind === 'reconcile' ? 'warn' : 'fail'}>
           {kind === 'removal' ? 'Removal failed' : kind === 'refused' ? 'Couldn’t publish · stays local' : 'Needs reconcile'}</Pill></span>}
         hint={kind === 'removal'
           ? `Deleted here and stopped replying, but ${host} hasn’t confirmed its removal. Gian retries with backoff and after reconnect.`
           : refused ? publishFailureText(refused, host)
           : `Publishing didn’t finish, so Gian can’t tell yet whether ${host} has it. It takes no company messages until this is settled. Reconcile checks the server first and never publishes twice.`}>
      <Button size="sm" icon={<RefreshCw />} disabled={pending} onClick={onRun}>
        {kind === 'reconcile' ? 'Reconcile' : 'Retry'}
      </Button>
    </Row>
  );
}

export { ACCESS_ENDED_TITLE };
