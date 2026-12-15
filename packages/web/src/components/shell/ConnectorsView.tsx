import { useEffect, useState } from 'react';
import { Plug, Plus } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { connectorSummary, loadBotConnectors, type BotConnector, type BotView } from '../../bots/bots-client.js';
import { useBots } from '../../bots/bots-store.js';
import { ConnectorPage, NewConnectorPage } from './ConnectorPage.js';
import { useConnectorsRevision } from '../../bots/connector-tokens.js';
import { BotAvatar } from '../AssistantAvatar.js';
import { SideHead } from './SideHead.js';

interface BotConnectorGroup {
  bot: BotView;
  bindings: BotConnector[];
}

/** Bots' connectors, grouped by bot, as the Connectors sidebar lists them. */
function useBotConnectors(): BotConnectorGroup[] | null {
  const bots = useBots();
  const revision = useConnectorsRevision();
  const [bindings, setBindings] = useState<Record<string, BotConnector[]> | null>(null);
  const botKey = (bots ?? []).map(bot => bot.id).join(',');
  useEffect(() => {
    if (bots === null) return;
    const controller = new AbortController();
    void Promise.all(bots.map(bot =>
      loadBotConnectors(bot.id, controller.signal).then(result => result.bindings).catch(() => [] as BotConnector[])))
      .then(lists => {
        if (!controller.signal.aborted) setBindings(Object.fromEntries(bots.map((bot, index) => [bot.id, lists[index]!])));
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botKey, bots === null, revision]);
  if (bots === null || bindings === null) return null;
  return bots.map(bot => ({ bot, bindings: bindings[bot.id] ?? [] }));
}

/** A connector's tab id: the bot and the binding. */
export function connectorTabId(botId: string, bindingId: string | null): string {
  return bindingId ? `${botId}:${bindingId}` : botId;
}

/**
 * The Connectors sidebar view (0.7.0 IDE shell): only what wakes or
 * informs bots — each bot's incoming connectors under the bot. A row opens
 * its tab. (The MCP servers Agents use are in Settings.)
 */
export function ConnectorsView({ selected, onOpenConnector }: {
  /** The connector tab in front, if any (`botId:bindingId`). */
  selected: string | null;
  onOpenConnector: (id: string, name: string, pinned: boolean) => void;
}) {
  const t = useT();
  const groups = useBotConnectors();
  return (
    <section className="sv connectors-view" data-testid="connectors-view">
      <SideHead title={t('ide.view.connectors')} />
      <div className="side-scroll">
        {groups === null && <p className="side-note">{t('timer.loading')}</p>}
        {groups?.map(group => (
          <div key={group.bot.id} className="conn-group" data-testid={`connectors-bot-${group.bot.id}`}>
            <div className="grp owner">
              <BotAvatar bot={group.bot} size={16} />
              <span className="grp-name">{group.bot.name}</span>
              <span className="n">{group.bindings.length}</span>
              <button
                type="button"
                className="ib grp-add"
                data-testid={`connectors-new-${group.bot.id}`}
                title={t('connector.new')}
                aria-label={`${t('connector.new')} · ${group.bot.name}`}
                onClick={() => onOpenConnector(connectorTabId(group.bot.id, null), t('connector.new'), true)}
              >
                <Plus aria-hidden />
              </button>
            </div>
            {group.bindings.length === 0 && (
              <button
                type="button"
                className={`arow${selected === connectorTabId(group.bot.id, null) ? ' on' : ''}`}
                data-testid={`connectors-none-${group.bot.id}`}
                onClick={() => onOpenConnector(connectorTabId(group.bot.id, null), group.bot.name, false)}
                onDoubleClick={() => onOpenConnector(connectorTabId(group.bot.id, null), group.bot.name, true)}
              >
                <span className="arow-sub">{t('connectors.none')}</span>
              </button>
            )}
            {group.bindings.map(binding => {
              const id = connectorTabId(group.bot.id, binding.id);
              return (
                <button
                  key={binding.id}
                  type="button"
                  className={`arow${selected === id ? ' on' : ''}`}
                  data-testid={`connector-row-${binding.id}`}
                  title={binding.name}
                  onClick={() => onOpenConnector(id, binding.name, false)}
                  onDoubleClick={() => onOpenConnector(id, binding.name, true)}
                >
                  <Plug size={14} aria-hidden />
                  <span className="arow-main">
                    <b>{binding.name}</b>
                    {binding.creatorBotId && <span className="arow-sub">{connectorSummary(binding, group.bot.name, t)}</span>}
                    <span className="arow-sub">{t(binding.wake ? 'connectors.wake' : 'connectors.recordOnly')}</span>
                  </span>
                </button>
              );
            })}
          </div>
        ))}
        {groups !== null && groups.length === 0 && <p className="side-note">{t('ide.connectors.noBots')}</p>}
      </div>
    </section>
  );
}

/** A connector's tab: `botId:bindingId`, or `botId` for a new one. */
export function ConnectorTab({ connectorId, attachName, onOpenConnector, onClose, onOpenConversation }: {
  connectorId: string;
  /** A new binding that joins this existing connector (by name). */
  attachName?: string;
  /** Opens another connector's tab in place of this one (issued, rotated). */
  onOpenConnector?: (id: string, name: string) => void;
  onClose?: () => void;
  onOpenConversation?: (sessionId: string) => void;
}) {
  const t = useT();
  const [botId, bindingId] = connectorId.split(':') as [string, string | undefined];
  const bots = useBots();
  const bot = bots?.find(candidate => candidate.id === botId) ?? null;
  if (bots === null) {
    return <div className="page detail-page connector-tab" data-testid="connector-tab"><div className="page-in"><p className="note">{t('timer.loading')}</p></div></div>;
  }
  if (!bot) {
    return <div className="page detail-page connector-tab" data-testid="connector-tab"><div className="page-in"><p className="note">{t('ide.connectors.gone')}</p></div></div>;
  }
  return bindingId
    ? <ConnectorPage bot={bot} bindingId={bindingId} onOpenConnector={onOpenConnector} onClose={onClose} onOpenConversation={onOpenConversation} />
    : <NewConnectorPage bot={bot} onOpenConnector={onOpenConnector} {...(attachName ? { attachName } : {})} />;
}
