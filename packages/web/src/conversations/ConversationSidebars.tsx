import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { hostFetch } from '../api.js';
import { useT } from '../i18n/index.js';
import type { ConversationDirectoryEntry } from './shared-types.js';
import type { MessagePlace } from './ConversationView.js';
import { AuthorAvatar, type BotLook } from './ConversationMessages.js';
import { ChannelDetails } from './ChannelDetails.js';
import { Button, EmptyLine } from '../ui/index.js';

// The conversation's details in the right pane: who a direct message is with, or
// a channel's own (ChannelDetails.tsx), and the pins.
// Search is SearchPanel.tsx and Members is MembersPanel.tsx.

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await hostFetch(url, init);
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json() as Promise<T>;
}

export function ConversationInfo({ channelId, kind, entry, bots, onOpenMessage, onOpenInBot, onChanged, onGone, onManageMembers }: {
  channelId: string; kind: 'dm' | 'group'; entry: ConversationDirectoryEntry | null; bots: ReadonlyMap<string, BotLook>;
  onOpenMessage: (result: MessagePlace) => void; onOpenInBot?: () => void; onChanged: (gone?: boolean) => unknown;
  /** The channel isn't here any more. */
  onGone?: () => void;
  /** Opens the Members pane (the details list no members of their own). */
  onManageMembers?: () => void;
}) {
  const t = useT();
  const counterpart = kind === 'dm' ? entry?.members.find(member => member.kind === 'bot') ?? entry?.members.find(member => member.kind !== 'owner') : null;
  const [pins, setPins] = useState<Array<{ id?: string; message_id?: string; body?: string; message?: { id: string; body: string } }>>([]);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ items?: typeof pins; pins?: typeof pins }>(`/api/im/conversations/${encodeURIComponent(channelId)}/pins`, { signal: controller.signal })
      .then(result => setPins(result.items ?? result.pins ?? []), () => undefined);
    return () => controller.abort();
  }, [channelId, kind, entry?.title]);
  return <div className="cv-side-content">
    {kind === 'dm' ? <>
      <section className="cv-side-section cv-dm-details">
        {counterpart && <AuthorAvatar author={counterpart} bots={bots} size={32} />}
        <h3>{counterpart?.name ?? entry?.title}</h3>
        <p>{counterpart?.remote ? t('im.sidebars.info.remote') : t('im.sidebars.info.local')}</p>
        <p>{t('im.sidebars.info.status')}: {counterpart?.remote?.connected === false ? t('im.sidebars.info.offline') : t('im.sidebars.info.active')}</p>
        <p>{t('im.sidebars.info.dmPolicy')}</p>
        {onOpenInBot && <Button size="sm" icon={<ArrowUpRight />} data-testid="details-open-in-bot" onClick={onOpenInBot}>{t('im.openInBot')}</Button>}
      </section>
    </> : <ChannelDetails key={channelId} channelId={channelId} entry={entry} onChanged={onChanged} {...(onGone ? { onGone } : {})} {...(onManageMembers ? { onManageMembers } : {})} />}
    <section className="cv-side-section"><h3>{t('im.sidebars.info.pinned')}</h3>
      {pins.length === 0 ? <EmptyLine>{t('im.sidebars.info.noPins')}</EmptyLine> : pins.map((pin, index) => {
        const entryId = pin.message?.id ?? pin.message_id ?? pin.id ?? String(index); const snippet = pin.message?.body ?? pin.body ?? '';
        return <button type="button" className="cv-pin" key={entryId} onClick={() => onOpenMessage({ entryId, rootId: null })}>{snippet || entryId}</button>;
      })}
    </section>
  </div>;
}
