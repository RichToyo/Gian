import { useEffect, useState, type FormEvent } from 'react';
import { useT } from '../i18n/index.js';
import { confirm } from '../feedback.js';
import { PA_CONNECTOR_ENDPOINT } from './pa-client.js';
import {
  connectorSummary,
  createBotConnector,
  loadBotConnectors,
  revokeBotConnector,
  type BotConnector,
  type BotView,
} from '../bots/bots-client.js';
import { useConnectorsRevision } from '../bots/connector-tokens.js';
import { useBots, useBotsAvailable } from '../bots/bots-store.js';
import '../styles/assistant-connectors.css';

/** One bot's connectors: who may post events into its conversation. */
export function BotConnectors({ bot }: { bot: Pick<BotView, 'id' | 'name'> }) {
  const t = useT();
  const revision = useConnectorsRevision();
  const [state, setState] = useState<{ available: boolean; bindings: BotConnector[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    loadBotConnectors(bot.id, controller.signal)
      .then(setState)
      .catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); });
    return () => controller.abort();
  }, [bot.id, revision]);

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError('');
    try {
      const result = await createBotConnector(bot.id, String(data.get('name') ?? '').trim(), data.get('wake') === 'on');
      setState(previous => previous && { ...previous, bindings: [...previous.bindings, result.binding] });
      setIssued({ name: result.binding.name, token: result.token });
      setCopied(false);
      form.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (binding: BotConnector) => {
    const ok = await confirm({
      title: t('connectors.revoke'),
      message: t('connectors.revokeConfirm').replace('{name}', binding.name),
      confirmLabel: t('connectors.revoke'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      if (await revokeBotConnector(bot.id, binding.id)) {
        setState(previous => previous && { ...previous, bindings: previous.bindings.filter(b => b.id !== binding.id) });
        if (issued?.name === binding.name) setIssued(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pac-job" data-testid={`pa-connectors-${bot.id}`}>
      <h3 className="pac-job-title">
        <span>{bot.name}</span>
      </h3>
      {state?.bindings.length === 0 && <p className="pac-empty">{t('connectors.none')}</p>}
      {state?.bindings.map(binding => (
        <div key={binding.id} className="pac-binding" data-testid={`pa-binding-${binding.id}`}>
          <span className="pac-name">{binding.name}</span>
          {binding.creatorBotId && <span className="pac-mode">{connectorSummary(binding, bot.name, t)}</span>}
          <span className="pac-mode">{t(binding.wake ? 'connectors.wake' : 'connectors.recordOnly')}</span>
          <button type="button" className="btn xs ghost" disabled={busy} onClick={() => { void revoke(binding); }}>
            {t('connectors.revoke')}
          </button>
        </div>
      ))}
      {issued && (
        <div className="pac-issued" role="status" data-testid="pa-connector-token">
          <p>{t('connectors.issued').replace('{name}', issued.name)}</p>
          <code className="pac-endpoint">POST {PA_CONNECTOR_ENDPOINT} · Authorization: Bearer …</code>
          <div className="pac-issued-actions">
            <button
              type="button"
              className="btn xs primary"
              onClick={() => {
                void navigator.clipboard.writeText(issued.token)
                  .then(() => setCopied(true))
                  .catch(() => setError(t('connectors.clipboard')));
              }}
            >
              {copied ? t('connectors.copied') : t('connectors.copyToken')}
            </button>
            <button type="button" className="btn xs ghost" onClick={() => setIssued(null)}>{t('common.close')}</button>
          </div>
        </div>
      )}
      {state?.available && (
        <form className="pac-form" onSubmit={event => { void create(event); }}>
          <input className="input" name="name" required maxLength={120} placeholder={t('connectors.namePlaceholder')}
                 aria-label={t('connectors.name')} />
          <label className="pac-wake">
            <input type="checkbox" name="wake" /> {t('connectors.wake')}
          </label>
          <button type="submit" className="btn xs secondary" disabled={busy}>{t('connectors.issue')}</button>
        </form>
      )}
      {state && !state.available && <p className="pac-empty">{t('connectors.loopbackOnly')}</p>}
      {error && <p className="pac-error" role="alert">{error}</p>}
    </section>
  );
}

/** Connectors page, first part: what may post events into a bot's
 *  conversation (CI, a script, a watcher), per bot. */
export function AssistantConnectors() {
  const t = useT();
  const bots = useBots();
  const available = useBotsAvailable();
  return (
    <div className="pac" data-testid="assistant-connectors">
      <div className="pac-head">
        <h2>{t('connectors.assistants')}</h2>
        <p>{t('connectors.assistantsHint')}</p>
      </div>
      {bots !== null && !available && <p className="pac-empty" data-testid="assistant-connectors-off">{t('connectors.assistantsOff')}</p>}
      {available && bots !== null && bots.length === 0 && <p className="pac-empty">{t('connectors.noBots')}</p>}
      {(bots ?? []).map(bot => <BotConnectors key={bot.id} bot={bot} />)}
    </div>
  );
}
