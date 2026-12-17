import type { ConversationSummary } from '../../api/contract';
import { useSession } from '../../stores/session';

export function BotOfflineNotice({ conversation }: { conversation: ConversationSummary }) {
  const { session } = useSession();
  const bot = conversation.kind === 'dm' ? conversation.members.find(member => member.kind === 'bot' && member.id !== session?.member.id) : undefined;
  if (!bot || bot.presence === 'online') return null;
  return <div className="bot-offline">{bot.presence === 'unknown' ? `Cannot confirm whether ${bot.display_name} is online. Replies may be delayed.` : `${bot.display_name}'s Gian Desktop (${bot.host_label ?? 'host'}) is offline. Messages are saved and may be answered later.`}</div>;
}
