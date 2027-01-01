/**
 * A bot's deadlines in words (v0.8.8, bots/bot-lifecycle.ts): those to come,
 * with what would take them back, and the ones that are over, with what did.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { CalendarClock, CalendarX2 } from 'lucide-react';
import { formatDayTime } from '@gian/shared';
import type { Deadline } from '../bots/bot-lifecycle.js';
import type { BotView } from '../bots/bots-client.js';
import { say } from '../connectors8/connector-parts.js';
import { isOver, useInbound } from '../connectors8/inbound.js';
import { useT } from '../i18n/index.js';
import { kindWords } from '../presentation/assistant-transcript.js';
import { Button, Row } from '../ui/index.js';

export interface DeadlineRow { id: string; name: string; help: ReactNode; at: number }
export interface DeadlineWords { coming: DeadlineRow[]; earlier: Array<DeadlineRow & { cancelled: boolean }> }

const NO_BOTS: BotView[] = [];

/** The connectors are read only when a deadline names one. */
export function useDeadlineWords(bot: BotView | undefined, deadlines: readonly Deadline[] | null): DeadlineWords {
  const t = useT();
  const named = deadlines?.some(deadline => deadline.connectorId) ?? false;
  const inbound = useInbound(useMemo(() => (named && bot ? [bot] : NO_BOTS), [named, bot]));
  const { loading, failed } = inbound;
  const bindings = bot ? inbound.of(bot.id)?.bindings : undefined;
  return useMemo(() => {
    const words: DeadlineWords = { coming: [], earlier: [] };
    for (const { id, note: name, at, state, connectorId, event, cancelledAt } of deadlines ?? []) {
      const connector = bindings?.find(binding => binding.id === connectorId);
      // Until its name is known the row says nothing about it.
      const who = connector?.name ?? (named && (loading || failed.length > 0) ? null : t('bots8.due.gone'));
      if (state === 'coming' || state === 'paused') {
        const falls = connector && !isOver(connector) ? say(t, event ? 'bots8.due.falls' : 'bots8.due.fallsAny', { connector: connector.name, event: kindWords(event) }) : '';
        const paused = state === 'paused' ? t('status.paused') : '';
        // The last words say which event it is: all of them are there to read.
        words.coming.push({ id, name, at, help: falls ? <span className="bt-falls">{[paused, falls].filter(Boolean).join(' · ')}</span> : paused });
        continue;
      }
      const was = say(t, 'bots8.due.was', { time: formatDayTime(at) });
      const cancelled = state === 'cancelled';
      words.earlier.push({
        id, name, cancelled, at: cancelledAt ?? (cancelled ? 0 : at),
        help: !cancelled ? (state === 'due' ? t('bots8.due.came') : '')
          : [cancelledAt && connectorId && who ? say(t, 'bots8.due.by', { connector: who }) : t('bots8.due.cancelled'), was].join(' · '),
      });
    }
    words.coming.sort((a, b) => a.at - b.at);
    return words;
  }, [bindings, deadlines, failed, loading, named, t]);
}

const STEP = 20;

/** Asked for: they are over, and a bot may have many. */
export function EarlierDeadlines({ items }: { items: DeadlineWords['earlier'] }) {
  const t = useT();
  const [shown, setShown] = useState(0);
  if (items.length === 0) return null;
  return (
    <>
      {shown > 0 && (
        <div role="list" aria-label={t('bots8.due.earlierLabel')} data-testid="botpane-earlier">{items.slice(0, shown).map(item => (
          <Row key={item.id} role="listitem" inline className="is-line" leading={item.cancelled ? <CalendarX2 aria-hidden /> : <CalendarClock aria-hidden />} label={item.name} help={item.help}
               control={item.at ? <span className="ui-row-help">{formatDayTime(item.at)}</span> : undefined} />
        ))}</div>
      )}
      <div className="ui-section-acts">
        {shown < items.length && (
          <Button size="sm" variant="ghost" data-testid="botpane-earlier-open" onClick={() => setShown(shown + STEP)}>{say(t, 'bots8.due.earlier', { n: items.length - shown })}</Button>
        )}
        {shown > 0 && <Button size="sm" variant="ghost" onClick={() => setShown(0)}>{t('bots8.due.earlierLess')}</Button>}
      </div>
    </>
  );
}
