import { useEffect, useState } from 'react';
import type { BotView } from '../bots/bots-client.js';
import { useImDirectoryVersion } from './im-directory.js';
import { useT } from '../i18n/index.js';
import { readRemoteBots } from '../operations/groups.js';
import { imRequest, ImRequestError } from './host-im-extras.js';
import { relabelRetiredCompanyIm } from './remote-origin.js';
import { Dialog, EmptyLine, PickList, PickRow, SearchInput } from '../ui/index.js';

interface Candidate {
  can_dm: boolean;
  connected: boolean;
  conversation_id?: string;
  member: { kind: string; is_local: boolean; id: string; local_bot_id?: string; display_name: string; handle: string; host_label?: string; status?: string };
}
type Peer = { id: string; name: string; handle: string; host?: string; connected?: boolean; localMember?: string; localBotId?: string; existingConversationId?: string };
type OpenResult = { channelId?: string; conversation?: { id: string } };

export function StartDmDialog({ bots, onClose, onOpen }: {
  bots: readonly BotView[]; onClose(): void; onOpen(id: string): void;
}) {
  const t = useT();
  const directoryVersion = useImDirectoryVersion();
  const [query, search] = useState('');
  const [members, setMembers] = useState<Peer[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [discovery, setDiscovery] = useState<'loading' | 'unavailable' | ''>('loading');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // The remote directory has presence, while DM search checks DM permissions.
    void Promise.allSettled([
      imRequest<{ dms: Candidate[] }>('dm/search?q=', 'GET', undefined, signal).then(relabelRetiredCompanyIm),
      readRemoteBots(signal),
    ]).then(([dmRes, remoteRes]) => {
      if (signal.aborted) return;
      const remote = remoteRes.status === 'fulfilled' ? remoteRes.value : [];
      const dmOk = dmRes.status === 'fulfilled';
      if (!dmOk && remote.length === 0) {
        setDiscovery('unavailable');
        return;
      }
      const presence = new Map(remote.filter(bot => bot.memberId).map(bot => [bot.memberId!, bot]));
      const inactiveStatuses = new Set(['offboarded', 'deleted', 'inactive', 'missing']);
      const seen = new Set<string>();
      const next: Peer[] = [];
      if (dmOk) {
        for (const row of dmRes.value.dms) {
          const { member } = row;
          seen.add(member.id);
          if (!row.can_dm || (member.status && inactiveStatuses.has(member.status))) continue;
          const bot = presence.get(member.id);
          next.push({
            id: member.id,
            name: member.display_name,
            handle: member.handle,
            ...(row.conversation_id ? { existingConversationId: row.conversation_id } : {}),
            ...(member.is_local
              ? { localMember: member.id, ...(member.local_bot_id ? { localBotId: member.local_bot_id } : {}) }
              : {
                  host: member.host_label || bot?.environmentName || t('im.startDm.remoteFallback'),
                  connected: bot?.connected ?? row.connected,
                }),
          });
        }
      }
      for (const bot of remote) {
        const memberId = bot.memberId ?? bot.remoteBotId;
        if (!memberId || seen.has(memberId) || inactiveStatuses.has(bot.status)) continue;
        if (bot.canDm === false || bot.dmVisibility === 'private') continue;
        seen.add(memberId);
        next.push({
          id: memberId,
          name: bot.name,
          handle: bot.handle ?? bot.remoteBotId,
          host: bot.environmentName || t('im.startDm.remoteFallback'),
          connected: bot.connected,
        });
      }
      setMembers(next);
      setDiscovery('');
    });
    return () => controller.abort();
  }, [t, directoryVersion]);

  const locals = new Map<string, Peer>();
  for (const peer of members) {
    if (!peer.localMember) continue;
    locals.set(peer.id, peer);
    if (peer.localBotId) locals.set(peer.localBotId, peer);
  }
  const peers: Peer[] = bots.filter(bot => bot.deletedAt == null).map(bot => {
    const member = locals.get('bot_' + bot.id) ?? locals.get(bot.id);
    return { id: bot.id, name: bot.name, handle: member?.handle ?? bot.id,
      ...(member?.existingConversationId ? { existingConversationId: member.existingConversationId } : {}),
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
        result = peer.existingConversationId
          ? { channelId: peer.existingConversationId }
          : await imRequest('dm', 'POST', peer.host ? { member_id: peer.id } : { bot_id: peer.id });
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

  const discoveryText = discovery === 'loading'
    ? t('im.startDm.loadingRemote')
    : discovery === 'unavailable'
      ? t('im.startDm.remoteUnavailable')
      : '';

  return (
    <Dialog
      title={t('im.startDm.title')}
      busy={busy}
      error={failed && t('im.startDm.openFailed')}
      onClose={onClose}
      data-testid="start-dm-dialog"
    >
      <SearchInput placeholder={t('im.startDm.searchPlaceholder')} value={query} onValueChange={search} onEnter={() => { if (shown[0]) void open(shown[0]); }} />
      <PickList>
        {shown.map(peer => (
          <PickRow
            key={(peer.host ? 'remote:' : 'local:') + peer.id}
            name={<>{peer.name} <span className="ui-pick-handle">@{peer.handle}</span></>}
            end={(
              <>
                {peer.host ? '@ ' + peer.host : t('im.startDm.local')}
                {peer.host && (peer.connected == null ? ` · ${t('im.startDm.statusUnknown')}` : peer.connected ? ` · ${t('im.startDm.statusOnline')}` : ` · ${t('im.startDm.statusOffline')}`)}
                {peer.existingConversationId ? ` · ${t('im.startDm.openExisting')}` : ''}
              </>
            )}
            onClick={() => void open(peer)}
          />
        ))}
      </PickList>
      {(discovery !== '' || shown.length === 0) && <EmptyLine busy={discovery === 'loading'}>{discoveryText || t(query.trim() ? 'im.startDm.noMatch' : 'im.dms.none')}</EmptyLine>}
    </Dialog>
  );
}
