/**
 * Who writes in a conversation with an agent. Its two sides are a dialogue, a
 * bubble at the right and the answers at the left (styles/chat-column.css), so
 * nobody's face or name is shown, but for a bot's over what it told a Worker:
 * those words are not the owner's.
 */
import { useMemo } from 'react';
import type { TranscriptAuthors } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { officialAgent } from '../agents/official-agents.js';
import { useT } from '../i18n/index.js';

/** The agent of a session: its name and the kind it is. */
export interface AgentLook { name: string; proxy: string | null }

/** A session without the name of its agent has only the kind ("claude"). */
export function agentLook(session: { agent_name?: string | null | undefined; executor: string; proxy_plugin_id?: string | null | undefined }): AgentLook {
  const { agent_name: name, executor, proxy_plugin_id: proxy } = session;
  return { name: name || officialAgent(executor)?.name || executor.charAt(0).toUpperCase() + executor.slice(1), proxy: proxy ?? executor };
}

type BotLook = Parameters<typeof BotAvatar>[0]['bot'];
const lookOf = (bot: BotLook | null) => (bot ? JSON.stringify([bot.id, bot.name, bot.icon, bot.color, bot.look]) : '');

/** The two sides, the same object for as long as nothing in it changes: every
 *  row of the transcript reads it. A Worker is told what to do by a bot
 *  (`boss`), and nobody else can write to it. */
export function useAuthors(agent: AgentLook, bot: BotLook | null = null, boss: BotLook | null = null): TranscriptAuthors {
  const t = useT();
  const { name } = agent;
  return useMemo(() => ({
    dialogue: true,
    user: boss ? { name: boss.name, shown: <span className="cv-from-bot" aria-hidden><BotAvatar bot={boss} size={16} /><b>{boss.name}</b></span> } : { name: t('channel.you') },
    agent: { name: bot?.name ?? name },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [t, name, lookOf(bot), lookOf(boss)]);
}
