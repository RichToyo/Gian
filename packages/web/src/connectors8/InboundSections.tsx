import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { MoreHorizontal, Plus } from 'lucide-react';
import { formatDayTime } from '@gian/shared';
import { revokeBotConnector, rotateBotConnector, updateBotConnector, type BotConnector, type BotConnectorEvent, type BotView } from '../bots/bots-client.js';
import { useBotAgentNowName } from '../botsv8/agent-now.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, cx, Dialog, IconButton, Row, Section, Status, Switch, useMenuButton, type MenuEntry, type StatusState } from '../ui/index.js';
import { HoldTab, TabInFrontContext } from '../workbench/dirty-tabs.js';
import { Tokens } from './AddConnector.js';
import { agoWords, errorWords, say } from './connector-parts.js';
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

/** A new token for a bot's binding: asked first, then shown once, over whatever
 *  part of the page is open. */
export function useNewToken(): { ask: (link: InboundLink) => Promise<void>; dialog: ReactNode } {
  const t = useT();
  const inFront = useContext(TabInFrontContext);
  const [fresh, setFresh] = useState<{ bot: BotView; binding: BotConnector; token: string | null } | null>(null);
  const ask = async ({ bot, binding }: InboundLink) => {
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
  return {
    ask,
    dialog: fresh && (
      <>
        <HoldTab />
        {/* The token is shown once: only its own buttons close it. */}
        <Dialog open={inFront} stays onClose={() => setFresh(null)} title={say(t, 'conn8.token.title', { bot: fresh.bot.name })}
                data-testid="conn8-new-token"
                footer={<Button variant="primary" data-testid="conn8-new-token-done" onClick={() => setFresh(null)}>{t('conn8.add.done')}</Button>}>
          <div className="conn-form"><Tokens issued={[fresh]} /></div>
        </Dialog>
      </>
    ),
  };
}

export type InboundTab = 'bots' | 'events' | 'send';

/** The events of a connector: whom they reach, what came, and how to send one. */
export function InboundPart({ part, entry, bots, inbound, marked, onAddBot, onNewToken, onOpenBot }: {
  part: InboundTab; entry: ConnectorEntry; bots: readonly BotView[]; inbound: Inbound;
  /** The binding somebody came for. */
  marked?: string | null;
  onAddBot: () => void;
  onNewToken: (link: InboundLink) => void;
  onOpenBot?: (botId: string) => void;
}) {
  const t = useT();
  const now = useNow();
  if (part === 'events') return <Events links={entry.inbound} now={now} />;
  if (part === 'send') {
    return (
      <Section title={t('conn8.send')}>
        <SendEvents links={entry.inbound} limits={inbound.of(entry.inbound[0]?.bot.id ?? '')?.limits} onNewToken={onNewToken} />
      </Section>
    );
  }
  const others = bots.filter(bot => !entry.inbound.some(link => link.bot.id === bot.id));
  return (
    <Section title={t('conn8.bots')} data-testid="conn8-inbound"
             aside={others.length > 0 && <Button size="sm" icon={<Plus />} data-testid="conn8-add-bot" onClick={onAddBot}>{t('conn8.inbound.addBot')}</Button>}>
      {entry.inbound.map(link => (
        <BotRow key={link.binding.id} link={link} now={now} name={entry.name} usage={inbound.of(link.bot.id)} marked={marked === link.binding.id}
                onNewToken={() => onNewToken(link)} onOpenBot={onOpenBot} />
      ))}
    </Section>
  );
}

function BotRow({ link, now, name, usage, marked, onNewToken, onOpenBot }: {
  link: InboundLink; now: number; name: string; usage: ReturnType<Inbound['of']>; marked: boolean;
  onNewToken: () => void; onOpenBot?: (botId: string) => void;
}) {
  const t = useT();
  const { bot, binding } = link;
  const agent = useBotAgentNowName(bot);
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
  const menu = useMenuButton((): MenuEntry[] => [
    ...(onOpenBot ? [{ id: 'open', label: t('conn8.bot.open'), onSelect: () => onOpenBot(bot.id) }] : []),
    { id: 'token', label: t('conn8.token.new'), onSelect: onNewToken },
    { id: 'copy-id', label: t('conn8.copyId'), onSelect: () => { void navigator.clipboard?.writeText(binding.id).catch(() => undefined); } },
    { kind: 'separator', id: 'sep' },
    { id: 'unbind', label: t('conn8.unbind'), danger: true, onSelect: () => void unbind() },
  ], { label: say(t, 'conn8.bot.more', { bot: bot.name }) });
  return (
    <Row
      ref={row} className={cx(marked && 'is-marked')} data-testid={`conn8-binding-${binding.id}`} data-marked={marked || undefined}
      leading={<span aria-hidden><BotAvatar bot={bot} size={20} /></span>}
      label={<>{bot.name}{agent && <span className="ui-row-help"> · {agent}</span>}</>}
      help={(
        <>
          <div data-testid={`conn8-life-${binding.id}`}>{lifeWords([link], now, t)}</div>
          {nearLimit(used, max) && <Status state="setup" data-testid={`conn8-near-${binding.id}`}>{say(t, used >= max ? 'conn8.limit.full' : 'conn8.limit.near', { n: used, max })}</Status>}
        </>
      )}
      control={(
        <>
          <span className="ui-row-value" aria-hidden data-testid={`conn8-wakes-${binding.id}`}>{t(saving ?? binding.wake ? 'conn8.wake' : 'conn8.recordOnly')}</span>
          <Switch checked={saving ?? binding.wake} aria-disabled={saving !== null || undefined} label={say(t, 'conn8.wake.label', { bot: bot.name })}
                  data-testid={`conn8-wake-${binding.id}`} onCheckedChange={wake => { if (saving === null) void setWake(wake); }} />
          <IconButton label={say(t, 'conn8.bot.more', { bot: bot.name })} icon={<MoreHorizontal />} data-testid={`conn8-menu-${binding.id}`} {...menu.button} />
          {menu.menu}
        </>
      )}
    />
  );
}

// ── Events ──

const RESULT: Record<BotConnectorEvent['result'], StatusState> = {
  ok: 'ready', listed: 'off', pending: 'waiting', failed: 'failed', ambiguous: 'setup', repeated: 'off', refused: 'failed',
};

function Events({ links, now }: { links: readonly InboundLink[]; now: number }) {
  const t = useT();
  const rows = eventRows(links);
  const several = links.length > 1;
  return (
    <Section title={t('conn8.events')} data-testid="conn8-events" foot={rows.some(({ event }) => event.result === 'listed') && t('conn8.events.listedLine')}>
      {rows.length === 0 && <Row label={t('conn8.noEvent')} help={t('conn8.noEvent.line')} data-testid="conn8-events-none" />}
      <div role="list">{rows.map(({ key, at, bot, event }) => {
        const why = event.reason ? t(`conn8.refused.${event.reason}`) : event.result === 'ambiguous' || event.result === 'failed' ? t(`conn8.result.${event.result}.why`) : null;
        return (
          <Row
            key={key} role="listitem" data-testid="conn8-event" label={event.kind ? <code className="mono">{event.kind}</code> : t('conn8.events.unread')}
            help={[several && bot.name, why].filter(Boolean).join(' · ')}
            control={(
              <>
                <time className="ui-row-value conn-time" dateTime={event.time}>{formatDayTime(at, now, true)}</time>
                <Status state={RESULT[event.result] ?? 'off'} data-result={event.result}>{`${t(`conn8.result.${event.result}`)}${(event.count ?? 1) > 1 ? ` ×${event.count}` : ''}`}</Status>
              </>
            )}
          />
        );
      })}</div>
    </Section>
  );
}
