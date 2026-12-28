import { BookText, Blocks, MessageCircle, Settings2, SquareTerminal, Zap } from 'lucide-react';
import type { ContentTab } from '../ui/index.js';
import type { BotSideTab } from './bot-side.js';

const TABS: readonly { tab: BotSideTab; label: string; icon: ContentTab<string>['icon'] }[] = [
  { tab: 'task', label: 'im.tabs.tasks', icon: Zap }, { tab: 'sessions', label: 'im.tabs.sessions', icon: SquareTerminal },
  { tab: 'plugin', label: 'im.tabs.plugins', icon: Blocks },
  { tab: 'memory', label: 'im.tabs.memory', icon: BookText }, { tab: 'settings', label: 'im.tabs.settings', icon: Settings2 },
];

/** The tabs of a bot's page beside its messages. */
export const botTabs = (t: (key: string) => string, prefix: string, needs: number): ContentTab<BotSideTab>[] =>
  TABS.map(({ tab, label, icon }) => ({ key: tab, label: t(label), icon, testId: `${prefix}${tab}`, ...(tab === 'task' ? { needs } : {}) }));

export const messagesTab = (t: (key: string) => string, testId: string): ContentTab<'messages'> => ({ key: 'messages', label: t('im.tabs.messages'), icon: MessageCircle, testId });
