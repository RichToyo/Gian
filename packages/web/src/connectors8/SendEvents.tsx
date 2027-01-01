import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, Row, Segmented, Select } from '../ui/index.js';
import { CodeBlock, say } from './connector-parts.js';
import type { InboundLink } from './connectors-adapter.js';
import { LIMITS, snippet, type SnippetKind } from './inbound.js';

const KINDS: SnippetKind[] = ['script', 'curl', 'json'];

/** What a script runs to send an event: ready to paste, for one of its bots. */
export function SendEvents({ links, limits = LIMITS, onNewToken }: {
  links: readonly InboundLink[];
  limits?: typeof LIMITS;
  /** Writes the files the commands need, where there are none. */
  onNewToken?: (link: InboundLink) => void;
}) {
  const t = useT();
  const [kind, setKind] = useState<SnippetKind>('script');
  const [botId, setBotId] = useState<string | null>(null);
  const link = links.find(candidate => candidate.bot.id === botId) ?? links[0];
  if (!link) return null;
  const event = snippet(link.binding, kind);
  const beat = snippet(link.binding, kind, true);
  const values = {
    n: limits.events_per_minute, size: Math.floor(limits.event_bytes / 1024), data: limits.data_bytes.toLocaleString('en-US'),
  };
  return (
    <div className="conn-send" data-testid="conn8-send" data-kind={kind}>
      <div className="ui-section-acts">
        <Segmented<SnippetKind> size="sm" label={t('conn8.send.how')} value={kind} onValueChange={setKind} testIdPrefix="conn8-send"
                                options={KINDS.map(value => ({ value, label: t(`conn8.send.${value}`) }))} />
        {links.length > 1 && kind !== 'json' && (
          <Select size="sm" aria-label={t('conn8.send.bot')} data-testid="conn8-send-bot" value={link.bot.id}
                  options={links.map(({ bot }) => ({ value: bot.id, label: say(t, 'conn8.send.to', { bot: bot.name }) }))}
                  onValueChange={setBotId} />
        )}
      </div>
      {event === null || beat === null ? (
        <Row label={t('conn8.send.noFiles')} data-testid="conn8-send-none"
             control={onNewToken && <Button size="sm" icon={<KeyRound />} data-testid="conn8-send-token" onClick={() => onNewToken(link)}>{t('conn8.token.new')}</Button>} />
      ) : (
        <>
          <p className="conn-line">{t(`conn8.send.${kind}.line`)}</p>
          <CodeBlock text={event} label={t('conn8.send.event')} testId="conn8-snippet" />
          <p className="conn-line">{link.binding.max_events ? say(t, 'conn8.send.beat.counts', { n: link.binding.max_events.toLocaleString('en-US') }) : t('conn8.send.beat.line')}</p>
          <CodeBlock text={beat} label={t('conn8.send.beat')} testId="conn8-snippet-beat" />
        </>
      )}
      {kind === 'json' && (
        <div data-testid="conn8-fields">
          {(['id', 'kind', 'data', 'thread_key'] as const).map(field => <Row key={field} label={<code className="mono">{field}</code>} help={say(t, `conn8.field.${field}`, values)} />)}
        </div>
      )}
      <p className="conn-line" data-testid="conn8-send-limits">{say(t, 'conn8.send.limits', values)}</p>
    </div>
  );
}
