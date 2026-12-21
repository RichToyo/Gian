import { CalendarClock, CircleHelp, Hash, MessageSquare, MessagesSquare, Plug, SquareTerminal } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Chip, type Tone } from '../ui/index.js';
import type { ResolvedOrigin } from './turn-origins.js';

/** WS-7: the WS-2 chip; a DM in the accent, a channel or thread in info,
 *  everything else (and Unknown source) neutral. */
const TONE: Partial<Record<ResolvedOrigin['origin']['kind'], Tone>> = { dm: 'accent', channel: 'info', thread: 'info' };

/** One turn's origin badge (PRD §5.3 Source Context Badge): DM, #channel,
 *  Thread · #channel, Automation · name, Connector · name, Workbench, or
 *  Unknown source when the turn carries no origin metadata. */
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
      <Chip className="src8" tone={TONE[origin.kind] ?? 'neutral'} icon={<Icon />} data-kind={origin.kind} title={origin.kind === 'unknown' ? t('bots8.source.unknownHint') : undefined}>
        {label}
      </Chip>
    </div>
  );
}
