import { useEffect, useId, useState } from 'react';
import { Archive, Hash } from 'lucide-react';
import { formatDayTime } from '@gian/shared';
import { imRequest } from '../../conversations/host-im-extras.js';
import { useT } from '../../i18n/index.js';
import { readArchivedChannels, type ChannelRecord } from '../../operations/groups.js';
import { Button, Dialog, EmptyLine, PickList, PickRow, SearchInput } from '../../ui/index.js';

type Channel = {
  conversation: { id: string; name?: string | null; topic?: string | null };
  joined: boolean;
  member_count?: number;
};

/** Finds a channel to join, and under those the archived ones: they are in no
 *  list of the app, and from here they come back (v0.8.6). */
export function ChannelBrowserDialog({ busy, joinError, onJoin, onRestore, onCreate, onClose }: {
  busy: boolean;
  joinError?: string | null;
  onJoin(id: string): void;
  onRestore(id: string, name: string): void;
  onCreate(): void;
  onClose(): void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [{ channels, words }, setFound] = useState<{ channels: Channel[]; words: string | null }>({ channels: [], words: null });
  const [error, setError] = useState(false);
  const archivedId = useId();
  const [archive, setArchive] = useState<{ channels: ChannelRecord[]; more: boolean } | 'failed' | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void readArchivedChannels(controller.signal).then(setArchive, () => { if (!controller.signal.aborted) setArchive('failed'); });
    return () => controller.abort();
  }, []);
  const asked = query.trim().toLocaleLowerCase();
  const archived = archive === null || archive === 'failed' ? [] : archive.channels.filter(channel => !asked || (channel.name ?? '').toLocaleLowerCase().includes(asked));

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void imRequest<{ channels: Channel[] }>('channels/search?q=' + encodeURIComponent(query), 'GET', undefined, controller.signal)
        .then(result => { setFound({ channels: result.channels, words: query }); setError(false); })
        .catch(() => { if (!controller.signal.aborted) setError(true); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query]);

  return (
    <Dialog
      title={t('im.browse.title')}
      busy={busy}
      error={joinError || (error && t('im.browse.failed'))}
      onClose={onClose}
      footer={<Button disabled={busy} onClick={onCreate} data-testid="channel-browse-create">{t('im.browse.createInstead')}</Button>}
    >
      <SearchInput value={query} placeholder={t('im.browse.searchPlaceholder')} onValueChange={setQuery}
                   // Not one of an older answer: joining is seen by others.
                   onEnter={() => { const first = channels[0]; if (first && words === query) onJoin(first.conversation.id); }} />
      <PickList data-testid="channel-browser-results">
        {channels.map(channel => (
          <PickRow
            key={channel.conversation.id}
            icon={<Hash />}
            name={channel.conversation.name || channel.conversation.id}
            sub={`${channel.conversation.topic || t('im.browse.public')}${channel.member_count != null ? ` · ${channel.member_count}` : ''}`}
            end={channel.joined ? t('im.browse.open') : t('im.browse.join')}
            onClick={() => onJoin(channel.conversation.id)}
          />
        ))}
      </PickList>
      {!error && words !== null && channels.length === 0 && <EmptyLine>{t(words ? 'im.browse.empty' : 'im.browse.none')}</EmptyLine>}
      {archived.length > 0 && <h3 className="ui-pick-label" id={archivedId}>{t('im.browse.archived')}</h3>}
      {archived.length > 0 && (
        <PickList aria-labelledby={archivedId} data-testid="channel-browser-archived">
          {archived.map(channel => (
            <PickRow
              key={channel.id}
              icon={<Archive />}
              name={channel.name || channel.id}
              sub={channel.archived_at ? t('im.browse.archivedOn').replace('{day}', formatDayTime(Date.parse(channel.archived_at))) : undefined}
              end={t('im.channel.restore')}
              disabled={busy}
              onClick={() => onRestore(channel.id, channel.name || channel.id)}
            />
          ))}
        </PickList>
      )}
      {archive === 'failed' ? <EmptyLine>{t('im.browse.archivedFailed')}</EmptyLine>
        : archive?.more && <EmptyLine>{t('im.browse.archivedMore')}</EmptyLine>}
    </Dialog>
  );
}
