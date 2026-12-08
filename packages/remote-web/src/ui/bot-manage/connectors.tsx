/**
 * A bot's connector bindings (docs/remote-bots.md): a local program sends
 * facts to the bot with its own credential. Remote Web makes the
 * credential, sends the Host only its SHA-256 digest and shows the
 * credential once; nothing stores it. Registration and revocation whose
 * outcome is unknown are retried with the original command id and input.
 * Revoking asks first.
 */

import { useEffect, useId, useState } from 'react';
import { generateUuidV7, type RemoteBot } from '@gian/remote-protocol';
import { createConnectorCredential } from '../../controller/connector-credential.js';
import type { BotCommandParams, BotCommandResult } from '../../controller/types.js';
import { useT } from '../../i18n/index.js';
import { ErrorNote, InlineConfirm, Section, outcomeUnknown, useBotCommand, useBotErrorText, useBotManagement, useBotQuery } from './common.js';

type Binding = BotCommandResult<'bots.connectors.list'>['bindings'][number];

/** A registration in flight: kept whole so a retry repeats it exactly. */
type Registration = { commandId: string; params: BotCommandParams<'bots.connectors.create'>; credential: string; name: string };

export function BotConnectors({ bot }: { bot: RemoteBot }) {
  const t = useT();
  const errorText = useBotErrorText();
  const [offset, setOffset] = useState(0);
  const [bindings, setBindings] = useState<Binding[]>([]);
  const query = useBotQuery('bots.connectors.list', { bot_id: bot.id, ...(offset ? { offset } : {}) }, `${bot.id}:${offset}`);
  useEffect(() => {
    if (!query.data) return;
    const page = query.data.bindings;
    setBindings(previous => (offset === 0 ? page : [...previous.filter(item => !page.some(p => p.id === item.id)), ...page]));
  }, [query.data, offset]);
  const [issued, setIssued] = useState<{ name: string; credential: string } | null>(null);
  return (
    <>
      {issued && <CredentialOnce name={issued.name} credential={issued.credential} onDone={() => setIssued(null)} />}
      <Section title={t('botm.connectors.title')} testId="rw-bm-connectors">
        <p className="rw-card-hint">{t('botm.connectors.hint')}</p>
        {query.error !== null && <ErrorNote onRetry={query.reload}>{errorText(query.error)}</ErrorNote>}
        {bindings.length === 0 && !query.loading && query.error === null && <p className="rw-card-hint">{t('botm.connectors.empty')}</p>}
        {bindings.length > 0 && (
          <ul className="rw-bm-list">
            {bindings.map(binding => <BindingRow key={binding.id} bot={bot} binding={binding}
              onRevoked={() => setBindings(previous => previous.filter(item => item.id !== binding.id))} />)}
          </ul>
        )}
        {query.loading && <span className="rw-bm-muted" role="status">{t('botm.loading')}</span>}
        {query.data?.next_offset != null && !query.loading && (
          <button type="button" className="btn sm ghost rw-bm-more" onClick={() => setOffset(query.data!.next_offset!)}>{t('botm.connectors.more')}</button>
        )}
      </Section>
      {!issued && <NewConnector bot={bot} onIssued={(name, credential) => { setIssued({ name, credential }); setOffset(0); query.reload(); }} />}
    </>
  );
}

function BindingRow({ bot, binding, onRevoked }: { bot: RemoteBot; binding: Binding; onRevoked: () => void }) {
  const t = useT();
  const command = useBotCommand();
  const errorText = useBotErrorText();
  const { online } = useBotManagement();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Fixed for this row, so a retry after an unknown outcome recovers the receipt.
  const [commandId] = useState(() => generateUuidV7());
  const revoke = () => {
        setBusy(true);
    setError(null);
    command('bots.connectors.revoke', { bot_id: bot.id, binding_id: binding.id }, { commandId }).then(
      () => { setConfirming(false); onRevoked(); },
      (caught) => {
        // Already revoked elsewhere: the binding is gone either way.
        if ((caught as { code?: string })?.code === 'RESOURCE_NOT_FOUND') { setConfirming(false); onRevoked(); return; }
        setError(caught);
      },
    ).finally(() => setBusy(false));
  };
  return (
    <li className="rw-bm-binding" data-testid={`rw-bm-binding-${binding.id}`}>
      <div className="rw-bm-binding-row">
        <span className="rw-bm-work-main">
          <span className="rw-bm-work-title">{binding.name}</span>
          <span className="rw-bm-work-sub">{t(binding.wake ? 'botm.connectors.wakes' : 'botm.connectors.quiet')}</span>
        </span>
        {!confirming && (
          <button type="button" className="btn xs danger-ghost" disabled={!online} onClick={() => setConfirming(true)}
            aria-label={t('botm.connectors.revokeNamed', { name: binding.name })}>
            {t('botm.connectors.revoke')}
          </button>
        )}
      </div>
      {confirming && (
        <InlineConfirm testId="rw-bm-revoke-confirm" busy={busy} confirmLabel={t('botm.connectors.revoke')}
          text={t('botm.connectors.revokeConfirm', { name: binding.name })}
          onCancel={() => { setConfirming(false); setError(null); }} onConfirm={revoke} />
      )}
      {error !== null && (
        <ErrorNote onRetry={outcomeUnknown(error) ? revoke : undefined}>{errorText(error)}</ErrorNote>
      )}
    </li>
  );
}

function NewConnector({ bot, onIssued }: { bot: RemoteBot; onIssued: (name: string, credential: string) => void }) {
  const t = useT();
  const command = useBotCommand();
  const errorText = useBotErrorText();
  const { online } = useBotManagement();
  const nameId = useId();
  const wakeId = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [wake, setWake] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState<Registration | null>(null);
  const send = (registration: Registration) => {
        setBusy(true);
    setError(null);
    command('bots.connectors.create', registration.params, { commandId: registration.commandId }).then(
      () => {
        setPending(null);
        setName('');
        setOpen(false);
        onIssued(registration.name, registration.credential);
      },
      (caught) => {
        setError(caught);
        // A refusal is final: forget the credential. An unknown outcome keeps
        // it for a retry with the same command.
        if (!outcomeUnknown(caught)) setPending(null);
      },
    ).finally(() => setBusy(false));
  };
  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    const { credential, digest } = await createConnectorCredential();
    const registration: Registration = { commandId: generateUuidV7(), credential, name: trimmed,
      params: { bot_id: bot.id, name: trimmed, wake, credential_digest: digest } };
    setPending(registration);
    send(registration);
  };
  if (!open) {
    return (
      <div className="rw-bm-add">
        <button type="button" className="btn sm secondary" disabled={!online} onClick={() => setOpen(true)}>{t('botm.connectors.add')}</button>
      </div>
    );
  }
  return (
    <Section title={t('botm.connectors.add')} testId="rw-bm-connector-new">
      <div className="rw-form">
        <div className="rw-form-row">
          <label className="rw-form-label" htmlFor={nameId}>{t('botm.connectors.name')}</label>
          <input id={nameId} className="rw-input" value={name} maxLength={120} disabled={busy || pending !== null}
            placeholder={t('botm.connectors.namePlaceholder')} onChange={event => setName(event.target.value)} />
        </div>
        <label className="rw-bm-check" htmlFor={wakeId}>
          <input id={wakeId} type="checkbox" checked={wake} disabled={busy || pending !== null} onChange={event => setWake(event.target.checked)} />
          <span>
            <span className="rw-bm-check-title">{t('botm.connectors.wake')}</span>
            <span className="rw-form-note">{t('botm.connectors.wakeHint')}</span>
          </span>
        </label>
        <p className="rw-form-note">{t('botm.connectors.credentialNote')}</p>
        {error !== null && (
          <ErrorNote onRetry={pending && outcomeUnknown(error) ? () => send(pending) : undefined}>{errorText(error)}</ErrorNote>
        )}
        <div className="rw-form-actions">
          <button type="button" className="btn sm ghost" disabled={busy} onClick={() => { setOpen(false); setPending(null); setError(null); }}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn sm primary" disabled={!online || busy || !name.trim() || pending !== null}
            onClick={() => void create()}>
            {busy ? t('botm.connectors.creating') : t('botm.connectors.create')}
          </button>
        </div>
      </div>
    </Section>
  );
}

/** The credential, once: copy it now; Done forgets it. */
function CredentialOnce({ name, credential, onDone }: { name: string; credential: string; onDone: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(credential).then(() => setCopied(true), () => setCopied(false));
  };
  return (
    <section className="rw-card rw-bm-credential" role="region" aria-label={t('botm.connectors.onceTitle', { name })} data-testid="rw-bm-credential">
      <h2 className="rw-card-title">{t('botm.connectors.onceTitle', { name })}</h2>
      <p className="rw-card-hint">{t('botm.connectors.onceHint')}</p>
      <div className="rw-bm-secret">
        <code className="rw-bm-secret-text" data-testid="rw-bm-credential-value">{credential}</code>
        <button type="button" className="btn xs secondary" onClick={copy}>{t(copied ? 'botm.connectors.copied' : 'botm.connectors.copy')}</button>
      </div>
      <div className="rw-form-actions">
        <button type="button" className="btn sm primary" onClick={onDone}>{t('botm.connectors.saved')}</button>
      </div>
    </section>
  );
}
