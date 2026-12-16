import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquarePlus, Search, X } from 'lucide-react';
import type { BotView } from '../bots/bots-client.js';
import { readRemoteBots } from '../operations/groups.js';
import { imRequest, ImRequestError } from './host-im-extras.js';

interface Candidate {
  can_dm: boolean;
  member: { kind: string; is_local: boolean; id: string; display_name: string; handle: string; host_label?: string };
}
type Peer = { id: string; name: string; handle: string; host?: string; connected?: boolean; localMember?: string };
type OpenResult = { channelId?: string; conversation?: { id: string } };

export function StartDmDialog({ bots, onClose, onOpen }: {
  bots: readonly BotView[]; onClose(): void; onOpen(id: string): void;
}) {
  const [query, search] = useState('');
  const [members, setMembers] = useState<Peer[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [discovery, setDiscovery] = useState('Loading remote bots...');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // The remote directory has presence, but only DM search checks DM permissions.
    void Promise.all([
      imRequest<{ dms: Candidate[] }>('dm/search?q=', 'GET', undefined, signal),
      readRemoteBots(signal).catch(() => []),
    ]).then(([result, remote]) => {
      if (signal.aborted) return;
      const presence = new Map(remote.map(bot => [bot.memberId, bot]));
      setMembers(result.dms.filter(row => row.can_dm && row.member.kind === 'bot').map(({ member }) => {
        const bot = presence.get(member.id);
        return { id: member.id, name: member.display_name, handle: member.handle,
          ...(member.is_local ? { localMember: member.id } : {
            host: member.host_label || bot?.environmentName || 'Remote',
            ...(bot ? { connected: bot.connected } : {}),
          }) };
      }));
      setDiscovery('');
    }).catch(() => { if (!signal.aborted) setDiscovery('Remote bots unavailable'); });
    return () => controller.abort();
  }, []);

  const locals = new Map(members.filter(peer => peer.localMember).map(peer => [peer.id, peer]));
  const peers: Peer[] = bots.filter(bot => bot.deletedAt == null).map(bot => {
    const member = locals.get('bot_' + bot.id);
    return { id: bot.id, name: bot.name, handle: member?.handle ?? bot.id,
      ...(member ? { localMember: member.id } : {}) };
  });
  peers.push(...members.filter(peer => peer.host));
  const needle = query.trim().replace(/^@/, '').toLowerCase();
  const shown = peers.filter(peer => [peer.name, peer.handle, peer.host].some(value => value?.toLowerCase().includes(needle)));

  async function open(peer: Peer) {
    setBusy(true);
    setFailed(false);
    try {
      let result: OpenResult;
      try {
        result = await imRequest('dm', 'POST', peer.host ? { member_id: peer.id } : { bot_id: peer.id });
      } catch (error) {
        // Legacy strict Hosts reject bot_id. Only use a confirmed local DM search match.
        if (!(error instanceof ImRequestError && error.status === 400 && peer.localMember)) throw error;
        result = await imRequest('dm', 'POST', { member_id: peer.localMember });
      }
      const channel = result.channelId ?? result.conversation?.id;
      if (!channel) throw new Error('Missing DM');
      onOpen(channel);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return createPortal(
    <div className="cv-modal-back" onMouseDown={event => { if (!busy && event.target === event.currentTarget) onClose(); }}>
      <div className="cv-modal" role="dialog" aria-modal="true" aria-label="Start DM"
           onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); onClose(); } }}>
        <header className="cv-modal-hd">
          <MessageSquarePlus aria-hidden /><h2>Start DM</h2><span className="cv-tr-fill" />
          <button className="cv-tr-btn" aria-label="Close" disabled={busy} onClick={onClose}><X aria-hidden /></button>
        </header>
        <label className="cv-forward-search"><Search aria-hidden />
          <input autoFocus placeholder="Search bots" value={query} onChange={event => search(event.target.value)} />
        </label>
        <ul className="cv-forward-targets">
          {shown.map(peer => <li key={(peer.host ? 'remote:' : 'local:') + peer.id}>
            <button className="cv-dm-choice" disabled={busy} onClick={() => void open(peer)}>
              <span>{peer.name}</span><span>@{peer.handle}</span>
              <small>{peer.host ? '@ ' + peer.host : 'Local'}
                {peer.host && (peer.connected == null ? ' · Unknown' : peer.connected ? ' · Online' : ' · Offline')}</small>
            </button>
          </li>)}
        </ul>
        {discovery || (!shown.length && 'No matching bots')}
        {failed && <span role="alert">Could not open DM. Try again.</span>}
      </div>
    </div>, document.body);
}
