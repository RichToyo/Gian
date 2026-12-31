/**
 * Which messages of a conversation notify (v0.8.7), in the menus of its row and
 * its title. The Host keeps it, for all devices. An older Host has no levels:
 * there is no such item then.
 */
import { Bell } from 'lucide-react';
import { runSetNotificationLevel } from '../operations/conversations.js';
import type { MenuItem } from '../ui/index.js';
import type { ConversationStore } from './conversation-store.js';
import type { ConversationDirectoryEntry } from './shared-types.js';

export type NotificationLevel = NonNullable<ConversationDirectoryEntry['notificationLevel']>;

const WORDS = { all: 'im.notify.all', mentions: 'im.notify.mentions', none: 'im.notify.none' } as const;

export function notificationsItem(t: (key: string) => string, entry: ConversationDirectoryEntry | null | undefined,
  set: (channelId: string, level: NotificationLevel | null) => void): MenuItem[] {
  if (!entry || entry.notificationLevel === undefined) return [];
  // In a direct message everything is to the owner.
  const levels = entry.kind === 'dm' ? ['all', 'none'] as const : ['all', 'mentions', 'none'] as const;
  const choice = (level: NotificationLevel | null): MenuItem => ({
    id: `notify-${level ?? 'settings'}`, label: t(level ? WORDS[level] : 'im.notify.settings'), radio: true, checked: entry.notificationLevel === level,
    ...(level === null && entry.notificationDefault ? { detail: t(entry.notificationDefault === 'none' ? 'im.notify.off' : WORDS[entry.notificationDefault]) } : {}),
    testId: `notify-${level ?? 'settings'}`, onSelect: () => set(entry.channelId, level),
  });
  return [{
    id: 'notify', label: t('im.notify'), icon: Bell, testId: 'notify-level', onSelect: () => undefined,
    submenu: [choice(null), ...levels.map(choice)],
  }];
}

export async function setNotificationLevel(store: ConversationStore, channelId: string, level: NotificationLevel | null): Promise<void> {
  await runSetNotificationLevel({ channelId, level });
  await store.loadDirectory().catch(() => undefined);
}
