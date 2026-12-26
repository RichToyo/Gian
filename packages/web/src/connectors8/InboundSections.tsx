import { useContext, useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Plus } from 'lucide-react';
import { revokeBotConnector, rotateBotConnector, updateBotConnector, type BotConnector, type BotConnectorEvent, type BotView } from '../bots/bots-client.js';
import { useBotAgentName } from '../bots/bots-store.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, Card, Chip, Dialog, IconButton, Section, Switch, cx, type Tone } from '../ui/index.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { Tokens } from './AddConnector.js';
import { agoWords, errorWords, say, timeWords } from './connector-parts.js';
import type { ConnectorEntry, InboundLink } from './connectors-adapter.js';
import { LIMITS, eventRows, lastBeat, lastEvent, refreshInbound, useNow, type Inbound } from './inbound.js';
import { SendEvents } from './SendEvents.js';

type T = ReturnType<typeof useT>;

/** The last signs of life, or that there has been none. */
export function lifeWords(links: readonly InboundLink[], now: number, t: T): string {
  const event = lastEvent(links);
  const beat = lastBeat(links);
  return [
    event === null ? t('conn8.noEvent') : say(t, 'conn8.lastEvent', { ago: agoWords(event, now, t) }),
    beat === null ? '' : say(t, 'conn8.lastBeat', { ago: agoWords(beat, now, t) }),
  ].filter(Boolean).join(' · ');
}

/** From here on somebody should hear about the limit. */
const nearLimit = (used: number, max: number) => used >= Math.ceil((max * 2) / 3);

/** Everything about the events of a connector: whom they reach, what came, and
 *  how to send one. */
export function InboundSections({ entry, bots, inbound, marked, onAddBot, onOpenBot }: {
  entry: ConnectorEntry; bots: readonly BotView[]; inbound: Inbound;
  /** The binding somebody came for. */
  marked?: string | null;
  onAddBot: () => void;
  onOpenBot?: (botId: string) => void;
}) {
  const t = useT();
  const now = useNow();
  const inFront = useContext(TabInFrontContext);
  const [fresh, setFresh] = useState<{ bot: BotView; binding: BotConnector; token: string | null } | null>(null);
  const others = bots.filter(bot => !entry.inbound.some(link => link.bot.id === bot.id));

  const newToken = async ({ bot, binding }: InboundLink) => {
    if (!await confirm({
      title: say(t, 'conn8.token.ask', { bot: bot.name }), message: t('conn8.token.ask.message'), confirmLabel: t('conn8.token.new.do'),
    })) return;
    try {
      const issued = await rotateBotConnector(bot.id, binding.id);
      setFresh({ bot, ...issued });
    } catch (failure) {
      toast({ kind: 'error', title: t('conn8.token.failed'), message: errorWords(failure) });
    }
    await refreshInbound(bot.id);
  };

  return (
    <>
      <Section
        title={t('conn8.bots')} className="c8-section" data-testid="conn8-inbound"
        aside={others.length > 0 && <button type="button" className="a8-link" data-testid="conn8-add-bot" onClick={onAddBot}><Plus aria-hidden />{t('conn8.inbound.addBot')}</button>}
      >
        <Card>
          {entry.inbound.map(link => (
            <BotRow key={link.binding.id} link={link} now={now} name={entry.name} usage={inbound.of(link.bot.id)} marked={marked === link.binding.id}
                    onNewToken={() => void newToken(link)} onOpenBot={onOpenBot} />
          ))}
        </Card>
      </Section>
      <Events links={entry.inbound} now={now} />
      <Section title={t('conn8.send')} className="c8-section">
        <Card variant="padded"><SendEvents key={entry.id} links={entry.inbound} limits={inbound.of(entry.inbound[0]?.bot.id ?? '')?.limits} onNewToken={link => void newToken(link)} /></Card>
      </Section>
      {fresh && (
        <>
          <HoldTab />
          <Dialog open={inFront} onClose={() => setFresh(null)} size="md" title={say(t, 'conn8.token.title', { bot: fresh.bot.name })} className="c8-add"
                  dismissOnScrim={false} data-testid="conn8-new-token"
                  footer={<Button variant="primary" data-testid="conn8-new-token-done" onClick={() => setFresh(null)}>{t('conn8.add.done')}</Button>}>
            <Tokens issued={[fresh]} />
          </Dialog>
        </>
      )}
    </>
  );
}

function BotRow({ link, now, name, usage, marked, onNewToken, onOpenBot }: {
  link: InboundLink; now: number; name: string; usage: ReturnType<Inbound['of']>; marked: boolean;
  onNewToken: () => void; onOpenBot?: (botId: string) => void;
}) {
  const t = useT();
  const { bot, binding } = link;
  const agent = useBotAgentName(bot.agentId);
  const openMenu = useContextMenu();
  const [saving, setSaving] = useState<boolean | null>(null);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => { if (marked) row.current?.scrollIntoView?.({ block: 'nearest' }); }, [marked]);
  const max = usage?.limits?.events_per_minute ?? LIMITS.events_per_minute;
  const used = usage?.usage?.events_last_minute ?? 0;

  const setWake = async (wake: boolean) => {
    setSaving(wake);
    try {
      await updateBotConnector(bot.id, binding.id, { wake });
    } catch (failure) {
      toast({ kind: 'error', title: t('conn8.wake.failed'), message: errorWords(failure) });
    }
    await refreshInbound(bot.id);
    setSaving(null);
  };
  const unbind = async () => {
    if (!await confirm({
      title: say(t, 'conn8.unbind.title', { bot: bot.name, name }), message: t('conn8.unbind.message'), confirmLabel: t('conn8.unbind.do'), danger: true,
    })) return;
    try {
      await revokeBotConnector(bot.id, binding.id);
      toast({ kind: 'success', message: say(t, 'conn8.unbind.done', { bot: bot.name, name }) });
    } catch (failure) {
      toast({ kind: 'error', title: t('conn8.unbind.failed'), message: errorWords(failure) });
    }
    await refreshInbound(bot.id);
  };
  const menu = (): ContextMenuEntry[] => [
    ...(onOpenBot ? [{ id: 'open', label: t('conn8.bot.open'), onSelect: () => onOpenBot(bot.id) }] : []),
    { id: 'token', label: t('conn8.token.new'), onSelect: onNewToken },
    { id: 'copy-id', label: t('conn8.copyId'), onSelect: () => { void navigator.clipboard?.writeText(binding.id).catch(() => undefined); } },
    { kind: 'separator', id: 'sep' },
    { id: 'unbind', label: t('conn8.unbind'), danger: true, onSelect: () => void unbind() },
  ];
  return (
    <div ref={row} className={cx('ui-row c8-bot', marked && 'is-marked')} data-testid={`conn8-binding-${binding.id}`} data-marked={marked || undefined}>
      <span className="c8-face" aria-hidden><BotAvatar bot={bot} size={28} /></span>
      <span className="ui-row-text">
        <span className="ui-row-label">{bot.name}{agent && <span className="c8-agent-name"> · {agent}</span>}</span>
        <span className="ui-row-help" data-testid={`conn8-life-${binding.id}`}>{lifeWords([link], now, t)}</span>
        {nearLimit(used, max) && <span className="ui-row-help c8-near" data-testid={`conn8-near-${binding.id}`}>{say(t, used >= max ? 'conn8.limit.full' : 'conn8.limit.near', { n: used, max })}</span>}
      </span>
      <span className="ui-row-control">
        <span className="c8-kind c8-wake" aria-hidden>{t(saving ?? binding.wake ? 'conn8.wake' : 'conn8.recordOnly')}</span>
        <Switch checked={saving ?? binding.wake} aria-disabled={saving !== null || undefined} label={say(t, 'conn8.wake.label', { bot: bot.name })}
                data-testid={`conn8-wake-${binding.id}`} onCheckedChange={wake => { if (saving === null) void setWake(wake); }} />
        <IconButton size="sm" label={say(t, 'conn8.bot.more', { bot: bot.name })} icon={<MoreHorizontal size={16} />} aria-haspopup="menu"
                    data-testid={`conn8-menu-${binding.id}`} onClick={event => openMenu(event, menu, event.currentTarget)} />
      </span>
    </div>
  );
}

// ── Events ──

const RESULT_TONE: Record<BotConnectorEvent['result'], Tone> = {
  ok: 'success', listed: 'neutral', pending: 'accent', failed: 'danger', ambiguous: 'warning', repeated: 'neutral', refused: 'danger',
};

function Result({ event }: { event: BotConnectorEvent }) {
  const t = useT();
  const why = event.reason ? t(`conn8.refused.${event.reason}`) : event.result === 'ambiguous' || event.result === 'failed' ? t(`conn8.result.${event.result}.why`) : null;
  return (
    <>
      <Chip tone={RESULT_TONE[event.result] ?? 'neutral'} data-result={event.result}>
        {t(`conn8.result.${event.result}`)}{(event.count ?? 1) > 1 && ` ×${event.count}`}
      </Chip>
      {why && <span className="c8-why">{why}</span>}
    </>
  );
}

function Events({ links, now }: { links: readonly InboundLink[]; now: number }) {
  const t = useT();
  const rows = eventRows(links);
  const several = links.length > 1;
  return (
    <Section title={t('conn8.events')} className="c8-section" data-testid="conn8-events">
      <Card>
        {rows.length === 0 ? (
          <div className="c8-none" data-testid="conn8-events-none"><strong>{t('conn8.noEvent')}</strong><span>{t('conn8.noEvent.line')}</span></div>
        ) : (
          <table className="c8-events">
            <thead>
              <tr>
                <th scope="col">{t('conn8.events.time')}</th><th scope="col">{t('conn8.events.kind')}</th>
                {several && <th scope="col">{t('conn8.events.bot')}</th>}<th scope="col">{t('conn8.events.result')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, at, bot, event }) => (
                <tr key={key} data-testid="conn8-event">
                  <td><time dateTime={event.time}>{timeWords(at, now)}</time></td>
                  <td>{event.kind ? <code title={event.kind}>{event.kind}</code> : <span className="c8-kind">{t('conn8.events.unread')}</span>}</td>
                  {several && <td>{bot.name}</td>}
                  <td><Result event={event} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {rows.some(({ event }) => event.result === 'listed') && <p className="c8-lead c8-foot">{t('conn8.events.listedLine')}</p>}
    </Section>
  );
}
