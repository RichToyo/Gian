/**
 * Status › Background (0.7.3): memory reviews, Automations and connector
 * events. They never post in the channel; each row expands to its safe
 * detail, loaded on demand, labelled with who sent it.
 */
import { useState } from 'react';
import { formatTime, MarkdownText } from '@gian/chat-ui';
import { Brain, ChevronRight, Clock, Webhook } from 'lucide-react';
import type { BackgroundPage } from '@gian/shared/bot-channel';
import { useT } from '../../i18n/index.js';
import type { BackgroundDetail, BotChannelAdapter } from './channel-adapter.js';
import { useBackground } from './channel-store.js';

type Entry = BackgroundPage['items'][number];

function Icon({ category }: { category: Entry['category'] }) {
  if (category === 'memory_prompt') return <Brain aria-hidden />;
  if (category === 'automation') return <Clock aria-hidden />;
  return <Webhook aria-hidden />;
}

function Row({ adapter, entry }: { adapter: BotChannelAdapter; entry: Entry }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<BackgroundDetail | null>(null);
  const [error, setError] = useState(false);
  const toggle = () => {
    if (!entry.hasDetail) return;
    const next = !open;
    setOpen(next);
    if (next && !detail) {
      setError(false);
      adapter.backgroundDetail(entry.id).then(setDetail).catch(() => setError(true));
    }
  };
  return (
    <div className={`bc-bgrow${entry.hasDetail ? ' has' : ''}${open ? ' open' : ''}`} data-testid={`background-${entry.id}`}>
      <div className="bgl">
        <span className="ic"><Icon category={entry.category} /></span>
        <span className="bt">
          <b><MarkdownText linksOnly>{entry.title}</MarkdownText></b>
          <small>{entry.sourceName}{entry.sourceName && entry.subtitle && ' · '}<MarkdownText linksOnly>{entry.subtitle}</MarkdownText></small>
        </span>
        <time dateTime={new Date(entry.createdAt).toISOString()}>{formatTime(entry.createdAt)}</time>
        {entry.hasDetail && (
          <button type="button" className="chev" aria-label={entry.title} aria-expanded={open} onClick={toggle}>
            <ChevronRight aria-hidden />
          </button>
        )}
      </div>
      {open && (
        <div className="det">
          {detail ? (
            <>
              <pre><MarkdownText linksOnly>{detail.safeDetail}</MarkdownText></pre>
              <div className="meta">
                {entry.category === 'connector_event'
                  ? t('channel.background.fromConnector').replace('{name}', entry.sourceName)
                  : t('channel.background.byAutomation')}
              </div>
            </>
          ) : error ? t('channel.background.detailFailed') : t('channel.loading')}
        </div>
      )}
    </div>
  );
}

export function BotBackgroundSection({ adapter, now }: { adapter: BotChannelAdapter; now: number }) {
  const t = useT();
  const { page, error } = useBackground(adapter);
  const items = page?.items ?? [];
  const today = items.filter(entry => new Date(entry.createdAt).toDateString() === new Date(now).toDateString()).length;
  return (
    <section className="bc-bg" data-testid="activity-background">
      <h3 className="av-h">
        {items.length > 0 && today === items.length ? t('channel.background.today') : t('channel.background.title')}
        {items.length > 0 && <span className="n">· {items.length}</span>}
      </h3>
      <p className="bc-bg-hint">{t('channel.background.hint')}</p>
      {error && !page && <p className="bc-bg-hint" role="alert">{t('channel.background.failed')}</p>}
      {page && items.length === 0 && <p className="bc-bg-hint">{t('channel.background.none')}</p>}
      {items.map(entry => <Row key={entry.id} adapter={adapter} entry={entry} />)}
    </section>
  );
}
