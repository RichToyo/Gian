import { CalendarClock, CircleHelp, Hash, MessageSquare, MessagesSquare, Plug, SquareTerminal } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { tip } from '../ui/index.js';
import type { ResolvedOrigin } from './turn-origins.js';

/** Where a turn came from (PRD §5.3 Source Context Badge): DM, #channel,
 *  Thread · #channel, Automation · name, Connector · name, Workbench, or
 *  Unknown source when the turn carries no origin metadata. The quiet line
 *  over a name, as IM's "replied to a thread" (v0.8.5). */
export function TurnOriginLabel({ resolved }: { resolved: ResolvedOrigin }) {
  const t = useT();
  const { origin } = resolved;
  const [Icon, label] = origin.kind === 'dm' ? [MessageSquare, t('bots8.source.dm')]
    : origin.kind === 'channel' ? [Hash, origin.name]
    : origin.kind === 'thread' ? [MessagesSquare, t('bots8.source.thread').replace('{channel}', origin.channel)]
    : origin.kind === 'automation' ? [CalendarClock, origin.name ? t('bots8.source.automationNamed').replace('{name}', origin.name) : t('bots8.source.automation')]
    : origin.kind === 'connector' ? [Plug, origin.name ? t('bots8.source.connectorNamed').replace('{name}', origin.name) : t('bots8.source.connector')]
    : origin.kind === 'workbench' ? [SquareTerminal, t('bots8.source.workbench')]
    : [CircleHelp, t('bots8.source.unknown')];
  return (
    <div className="src8-turn" data-testid="turn-origin" data-kind={origin.kind} data-via={resolved.via ?? undefined} data-ref={resolved.ref ?? undefined}>
      <span {...(origin.kind === 'unknown' && tip(t('bots8.source.unknownHint')))}><Icon aria-hidden />{label}</span>
    </div>
  );
}
