import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Hash, Search } from 'lucide-react';
import { imRequest } from '../../conversations/host-im-extras.js';
import { useT } from '../../i18n/index.js';
import { DialogShell } from '../../views/workspace-dialog.js';

type Channel = {
  conversation: { id: string; name?: string | null; topic?: string | null };
  joined: boolean;
  member_count?: number;
};

export function ChannelBrowserDialog({ busy, joinError, onJoin, onCreate, onClose }: {
  busy: boolean;
  joinError?: string | null;
  onJoin(id: string): void;
  onCreate(): void;
  onClose(): void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [channels, setChannels] = useState<Channel[]>([]);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void imRequest<{ channels: Channel[] }>('channels/search?q=' + encodeURIComponent(query), 'GET', undefined, controller.signal)
        .then(result => { setChannels(result.channels); setError(false); })
        .catch(() => { if (!controller.signal.aborted) setError(true); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query]);

  return createPortal(
    <DialogShell title={t('im.browse.title')} busy={busy} onClose={onClose}>
      <div className="grp-create im-channel-browser">
        <label className="cv-forward-search"><Search aria-hidden />
          <input autoFocus value={query} disabled={busy} placeholder={t('im.browse.searchPlaceholder')}
                 onChange={event => setQuery(event.target.value)} />
        </label>
        <ul className="cv-forward-targets" data-testid="channel-browser-results">
          {channels.map(channel => <li key={channel.conversation.id}>
            <button className="cv-dm-choice" disabled={busy} onClick={() => onJoin(channel.conversation.id)}>
              <span><Hash aria-hidden />{channel.conversation.name || channel.conversation.id}</span>
              <span>{channel.joined ? t('im.browse.open') : t('im.browse.join')}</span>
              <small>{channel.conversation.topic || t('im.browse.public')}{channel.member_count != null ? ` · ${channel.member_count}` : ''}</small>
            </button>
          </li>)}
        </ul>
        {(error || joinError) && <p role="alert">{joinError || t('im.browse.failed')}</p>}
        {!error && channels.length === 0 && <p>{t('im.browse.empty')}</p>}
        <div className="wsn-actions im-browse-actions">
          <button type="button" className="btn sm secondary" disabled={busy} onClick={onCreate} data-testid="channel-browse-create">{t('im.browse.createInstead')}</button>
        </div>
      </div>
    </DialogShell>, document.body);
}
