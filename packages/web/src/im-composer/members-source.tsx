/** `@` in a conversation: its people and bots (v0.8.5). The pick stays words, `@Name`; the message says who is meant. */
import { useMemo, useRef } from 'react';
import type { ConversationActor } from '../conversations/shared-types.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import type { SuggestItem, SuggestSource } from '../components/composer/suggest.js';
import { useT } from '../i18n/index.js';

interface MemberItem extends SuggestItem { bot: ConversationActor }

export function useMemberSource(bots: readonly ConversationActor[] | undefined, onPick: ((id: string, name: string) => void) | undefined): SuggestSource | null {
  const t = useT();
  const latest = useRef(onPick);
  latest.current = onPick;
  // By value: the caller's list is a new array on every render.
  const key = JSON.stringify((bots ?? []).map(bot => [bot.id, bot.name, bot.avatarUrl ?? null, bot.remote?.environmentName ?? null, bot.remote?.connected ?? null]));
  const known = useRef(bots);
  known.current = bots;
  const on = Boolean(bots?.length && onPick);
  return useMemo<SuggestSource<MemberItem> | null>(() => {
    if (!on) return null;
    const find = (query: string) => (known.current ?? []).filter(bot => bot.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
    return {
      id: 'members',
      label: t('composer.suggest.members'),
      match: before => {
        // A name may have spaces: the words after `@` go on being looked for while some name has them.
        const found = /(?:^|[\s(])@([^\n@]{0,60})$/.exec(before);
        return found && (!/\s/.test(found[1]!) || find(found[1]!).length > 0) ? { query: found[1]!, length: found[1]!.length + 1 } : null;
      },
      items: query => find(query).map(bot => ({
        key: bot.id, title: bot.name, group: t('composer.suggest.members'), bot,
        hint: !bot.remote ? undefined : bot.remote.connected ? bot.remote.environmentName : t('groups.host.offline').replace('{host}', bot.remote.environmentName),
        testId: `mention-option-${bot.id}`,
        picture: <BotAvatar bot={bot} remote={bot.remote ? { avatarUrl: bot.avatarUrl } : undefined} />,
      })),
      pick: ({ bot }, { afterwards }) => {
        // The words first: without them the draft would add the name a second time.
        afterwards(() => latest.current?.(bot.id, bot.name));
        return `@${bot.name}`;
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, key, t]) as SuggestSource | null;
}
