import { useEffect, useState, type FormEvent } from 'react';
import { ArrowRight, Archive, BellRing, Copy, History, Plug, RefreshCw, Terminal, Trash2 } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { useT } from '../../i18n/index.js';
import { confirm, toast } from '../../feedback.js';
import { PA_CONNECTOR_ENDPOINT } from '../../assistants/pa-client.js';
import {
  createBotConnector,
  loadBotConnectors,
  rotateBotConnector,
  revokeBotConnector,
  type BotConnector,
  type BotEvent,
  type BotView,
} from '../../bots/bots-client.js';
import { refreshBot, useBotAgentName, useBotDetail } from '../../bots/bots-store.js';
import {
  connectorToken,
  notifyConnectorsChanged,
  rememberConnectorToken,
  useConnectorsRevision,
} from '../../bots/connector-tokens.js';
import { BotAvatar } from '../AssistantAvatar.js';
import '../../styles/detail-page.css';

/** Where local scripts post events (this Mac's Host). */
export function connectorEndpoint(): string {
  return `${window.location.origin}${PA_CONNECTOR_ENDPOINT}`;
}

/** The command that sends a test event, with the token when it is known. */
export function connectorCurl(token: string | null): string {
  return [
    `curl -X POST ${connectorEndpoint()} \\`,
    `  -H "Authorization: Bearer ${token ?? '$GIAN_CONNECTOR_TOKEN'}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '{"id":"test-1","kind":"test","data":{"text":"Hello from curl"}}'`,
  ].join('\n');
}

function copyText(text: string, done: string, failed: string): void {
  void navigator.clipboard?.writeText(text)
    .then(() => toast({ kind: 'success', message: done }))
    .catch(() => toast({ kind: 'error', message: failed }));
}

/** One line of what an event carried (its data, briefly). */
function eventSummary(event: BotEvent): string {
  const data = (event.payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return '';
  const parts = Object.entries(data as Record<string, unknown>)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    .slice(0, 3)
    .map(([key, value]) => `${key}: ${String(value)}`);
  return parts.join(' · ');
}

/**
 * A connector as a tab (0.7.0 mockup): its endpoint and token (copy,
 * rotate), whether an event wakes the bot or is only recorded, which bot
 * it reaches, its recent events with what became of each, a test command
 * to try it from a terminal, and Revoke.
 */
export function ConnectorPage({ bot, bindingId, onOpenConnector, onClose, onOpenConversation }: {
  bot: BotView;
  bindingId: string;
  onOpenConnector?: (id: string, name: string) => void;
  onClose?: () => void;
  onOpenConversation?: (sessionId: string) => void;
}) {
  const t = useT();
  const revision = useConnectorsRevision();
  const detail = useBotDetail(bot.id);
  const agent = useBotAgentName(bot.agentId) ?? '';
  const [binding, setBinding] = useState<BotConnector | null | undefined>(undefined);
  const [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const token = binding?.managed ? null : connectorToken(bindingId);

  useEffect(() => {
    const controller = new AbortController();
    loadBotConnectors(bot.id, controller.signal)
      .then(result => {
        setAvailable(result.available);
        setBinding(result.bindings.find(candidate => candidate.id === bindingId) ?? null);
      })
      .catch(() => { if (!controller.signal.aborted) setBinding(null); });
    return () => controller.abort();
  }, [bot.id, bindingId, revision]);

  if (binding === undefined) {
    return <div className="page detail-page connector-tab" data-testid="connector-tab"><div className="page-in"><p className="note">{t('timer.loading')}</p></div></div>;
  }
  if (binding === null) {
    return (
      <div className="page detail-page connector-tab" data-testid="connector-tab">
        <div className="page-in"><p className="note" data-testid="connector-gone">{t('connector.revoked')}</p></div>
      </div>
    );
  }

  /** Issue a new token (optionally switching the mode) and retire this one. */
  const reissue = async (wake: boolean, question: { title: string; message: string; confirmLabel: string }) => {
    if (!(await confirm({ ...question, danger: false }))) return;
    setBusy(true);
    try {
      const issued = await rotateBotConnector(bot.id, binding.id, wake);
      if (issued.token) rememberConnectorToken(issued.binding.id, issued.token);
      notifyConnectorsChanged();
      onOpenConnector?.(`${bot.id}:${issued.binding.id}`, issued.binding.name);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  const revoke = async () => {
    const ok = await confirm({
      title: t('connectors.revoke'),
      message: t('connector.revoke.message').replace('{name}', binding.name),
      confirmLabel: t('connectors.revoke'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await revokeBotConnector(bot.id, binding.id);
      notifyConnectorsChanged();
      onClose?.();
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const events = (detail?.events ?? [])
    .filter(event => event.source === 'connector' && (event.payload as { bindingId?: unknown }).bindingId === binding.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 12);
  const outcome = (event: BotEvent) => {
    if (event.delivery === 'failed') return t('connector.event.failed').replace('{error}', event.error ?? '');
    if (event.delivery === 'cancelled') return t('bot.cancelled');
    if (event.seenAt) return t('connector.event.seen').replace('{time}', formatTime(event.seenAt));
    return event.wake ? t('connector.event.waiting') : t('connector.event.recorded');
  };
  const curl = binding.send_command
    ? `printf '%s' '{"id":"test-1","kind":"test","data":{"text":"Hello from Gian"}}' | ${binding.send_command}`
    : connectorCurl(token);

  return (
    <div className="page detail-page connector-tab" data-testid="connector-tab">
      <div className="page-in">
        <div className="ph">
          <span className="ph-ico"><Plug aria-hidden /></span>
          <div className="ph-main">
            <h1>{binding.name}</h1>
            <div className="sub">
              <span className="owner"><BotAvatar bot={bot} size={16} />{bot.name}</span>
              <span className="pill-st" data-testid="connector-status">{t('connector.listening')}</span>
            </div>
          </div>
          <div className="ph-acts">
            <button type="button" className="btn sm ghost" data-testid="connector-copy-test"
                    onClick={() => copyText(curl, t('connector.copied.test'), t('connectors.clipboard'))}>
              <Terminal size={14} aria-hidden />{t('connector.copyTest')}
            </button>
          </div>
        </div>

        {token && (
          <div className="issued" role="status" data-testid="connector-token-once">{t('connector.tokenOnce')}</div>
        )}
        <div className="kvs">
          <div className="kv">
            <span>{t('connector.endpoint')}</span>
            <span className="v"><span className="field" data-testid="connector-endpoint">{connectorEndpoint()}</span></span>
            <span className="acts">
              <button type="button" className="btn sm ghost" onClick={() => copyText(connectorEndpoint(), t('connectors.copied'), t('connectors.clipboard'))}>
                <Copy size={14} aria-hidden />{t('connector.copy')}
              </button>
            </span>
          </div>
          <div className="kv">
            <span>{t('connector.token')}</span>
            <span className="v">
              <span className="field" data-testid="connector-token">{token ? `${token.slice(0, 8)}••••••••••••${token.slice(-4)}` : 'pa1_••••••••••••••••'}</span>
              <small>{token ? t('connector.token.copyNow') : t('connector.token.hidden')}</small>
            </span>
            <span className="acts">
              <button type="button" className="btn sm ghost" disabled={!token} data-testid="connector-copy-token"
                      title={token ? undefined : t('connector.token.hidden')}
                      onClick={() => token && copyText(token, t('connectors.copied'), t('connectors.clipboard'))}>
                <Copy size={14} aria-hidden />{t('connector.copy')}
              </button>
              <button type="button" className="btn sm ghost" disabled={busy || !available} data-testid="connector-rotate"
                      onClick={() => void reissue(binding.wake, {
                        title: t('connector.rotate.title'),
                        message: t('connector.rotate.message').replace('{name}', binding.name),
                        confirmLabel: t('connector.rotate'),
                      })}>
                <RefreshCw size={14} aria-hidden />{t('connector.rotate')}
              </button>
            </span>
          </div>
          <div className="kv">
            <span>{t('connector.mode')}</span>
            <span className="v">
              <span className="seg" role="group" aria-label={t('connector.mode')} data-testid="connector-mode">
                {([true, false] as const).map(wake => (
                  <button
                    key={String(wake)}
                    type="button"
                    className={binding.wake === wake ? 'on' : ''}
                    aria-pressed={binding.wake === wake}
                    disabled={busy || !available}
                    onClick={() => {
                      if (binding.wake === wake) return;
                      void reissue(wake, {
                        title: t('connector.mode.switchTitle'),
                        message: t('connector.mode.switchMessage'),
                        confirmLabel: t('connector.mode.switch'),
                      });
                    }}
                  >
                    {wake ? <BellRing size={14} aria-hidden /> : <Archive size={14} aria-hidden />}
                    {t(wake ? 'connector.mode.wake' : 'connector.mode.record')}
                  </button>
                ))}
              </span>
            </span>
            <span />
          </div>
          <div className="kv">
            <span>{t('connector.wakes')}</span>
            <span className="v">
              <BotAvatar bot={bot} size={16} />
              <b>{bot.name}</b>
              {agent && <small>· {agent}</small>}
            </span>
            <span className="acts">
              {bot.sessionId && onOpenConversation && (
                <button type="button" className="btn sm ghost" data-testid="connector-open-bot" onClick={() => onOpenConversation(bot.sessionId!)}>
                  {t('connector.openBot')}
                </button>
              )}
            </span>
          </div>
        </div>
        <p className="note" data-testid="connector-mode-note">{t(binding.wake ? 'connector.mode.wakeNote' : 'connector.mode.recordNote')}</p>

        <div className="sec-h"><History size={14} aria-hidden />{t('connector.events')}<span className="r">{t('connector.events.did')}</span></div>
        <div className="tbl" data-testid="connector-events">
          {events.length === 0 && <div className="tr none"><span className="what">{t('connectors.none.events')}</span></div>}
          {events.map(event => (
            <div className="tr events" key={event.id} data-testid={`connector-event-${event.id}`}>
              <span className="when">{formatTime(event.createdAt)}</span>
              <span className="what">
                <code>{event.kind.replace(/^connector\./, '')}</code>
                {eventSummary(event) && <small>{eventSummary(event)}</small>}
              </span>
              <span className="what">{outcome(event)}</span>
              {event.seenAt && bot.sessionId && onOpenConversation
                ? (
                  <button type="button" className="go" onClick={() => onOpenConversation(bot.sessionId!)}>
                    {t('connector.openConversation')}<ArrowRight size={13} aria-hidden />
                  </button>
                )
                : <span />}
            </div>
          ))}
        </div>

        <div className="sec-h"><Terminal size={14} aria-hidden />{t('connector.test')}</div>
        <pre className="curl" data-testid="connector-curl">
          <button type="button" className="ib cp" title={t('connector.copy')} aria-label={t('connector.copy')}
                  onClick={() => copyText(curl, t('connector.copied.test'), t('connectors.clipboard'))}>
            <Copy size={14} aria-hidden />
          </button>
          {curl}
        </pre>
        {!available && <p className="note">{t('connectors.loopbackOnly')}</p>}

        <div className="danger">
          <p><b>{t('connector.revoke.title')}</b>{t('connector.revoke.hint')}</p>
          <button type="button" className="btn sm danger-ghost" disabled={busy} data-testid="connector-revoke" onClick={() => void revoke()}>
            <Trash2 size={14} aria-hidden />{t('connectors.revoke')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** A bot's new connector: a name and the mode; the token shows once on the
 *  connector's page. */
export function NewConnectorPage({ bot, onOpenConnector, attachName }: {
  bot: BotView;
  onOpenConnector?: (id: string, name: string) => void;
  /** Attach an existing connector (0.8 S16, C7): its name is fixed so the
   *  binding joins it in Connectors & MCP. */
  attachName?: string;
}) {
  const t = useT();
  const [name, setName] = useState(attachName ?? '');
  const [wake, setWake] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError('');
    try {
      const issued = await createBotConnector(bot.id, name.trim(), wake);
      rememberConnectorToken(issued.binding.id, issued.token);
      notifyConnectorsChanged();
      void refreshBot(bot.id);
      onOpenConnector?.(`${bot.id}:${issued.binding.id}`, issued.binding.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page detail-page connector-tab" data-testid="connector-tab">
      <div className="page-in">
        <div className="ph">
          <span className="ph-ico"><Plug aria-hidden /></span>
          <div className="ph-main">
            <h1>{attachName ? t('connector.attach.title').replace('{name}', attachName) : t('connector.new.title')}</h1>
            <div className="sub"><span className="owner"><BotAvatar bot={bot} size={16} />{bot.name}</span></div>
          </div>
        </div>
        <form className="kvs" onSubmit={event => { void submit(event); }} data-testid="connector-new-form">
          <div className="kv">
            <span>{t('connectors.name')}</span>
            <span className="v">
              <input className="input" value={name} maxLength={120} autoFocus={!attachName} placeholder={t('connectors.namePlaceholder')}
                     aria-label={t('connectors.name')} readOnly={!!attachName} data-testid="connector-new-name"
                     onChange={event => setName(event.target.value)} />
              {attachName && <span className="note" data-testid="connector-attach-note">{t('connector.attach.note').replace('{bot}', bot.name)}</span>}
            </span>
            <span />
          </div>
          <div className="kv">
            <span>{t('connector.mode')}</span>
            <span className="v">
              <span className="seg" role="group" aria-label={t('connector.mode')}>
                <button type="button" className={wake ? 'on' : ''} aria-pressed={wake} onClick={() => setWake(true)}>
                  <BellRing size={14} aria-hidden />{t('connector.mode.wake')}
                </button>
                <button type="button" className={!wake ? 'on' : ''} aria-pressed={!wake} onClick={() => setWake(false)}>
                  <Archive size={14} aria-hidden />{t('connector.mode.record')}
                </button>
              </span>
            </span>
            <span className="acts">
              <button type="submit" className="btn sm primary" disabled={busy || !name.trim()} data-testid="connector-issue">
                {t('connectors.issue')}
              </button>
            </span>
          </div>
        </form>
        <p className="note">{t(wake ? 'connector.mode.wakeNote' : 'connector.mode.recordNote')}</p>
        {error && <p className="note" role="alert">{error}</p>}
      </div>
    </div>
  );
}
