import { isBotColor, isBotIcon, type BotColor, type BotIcon } from '@gian/shared';
import { BOT_AGENT_REFUSED, type BotAgentTools } from './bot-agents.js';
import type { PaBotConversations } from './bot-conversation.js';
import type { PaStore } from './store.js';

export interface BotCreationDeps {
  store: PaStore;
  listAgents: () => { id: string }[];
  agentTools?: Pick<BotAgentTools, 'check'> | null;
  conversations?: PaBotConversations | null;
}

export async function checkBotAgent(deps: BotCreationDeps, agentId: string) {
  if (!deps.listAgents().some(agent => agent.id === agentId)) throw new Error('Unknown or disabled Agent');
  if (await deps.agentTools?.check(agentId, 15_000) === 'no') throw new Error(BOT_AGENT_REFUSED);
  if (!deps.listAgents().some(agent => agent.id === agentId)) throw new Error('Unknown or disabled Agent');
}

export async function createOwnerBot(deps: BotCreationDeps, input: Parameters<PaStore['createBot']>[0], authorize?: () => void) {
  await checkBotAgent(deps, input.agentId);
  authorize?.();
  const bot = deps.store.createBot(input);
  try {
    await deps.conversations?.ensure(bot.id);
    return { bot: deps.store.requireBot(bot.id), conversationError: null };
  } catch (error) {
    return { bot: deps.store.requireBot(bot.id), conversationError: error instanceof Error ? error.message : String(error) };
  }
}

/** A bot's icon and colour from a request body: only the shared sets. */
export function botAppearance(body: Record<string, unknown>): { icon?: BotIcon; color?: BotColor } | { error: string } {
  const out: { icon?: BotIcon; color?: BotColor } = {};
  if (body.icon !== undefined && body.icon !== null) {
    if (!isBotIcon(body.icon)) return { error: 'Unknown bot icon' };
    out.icon = body.icon;
  }
  if (body.color !== undefined && body.color !== null) {
    if (!isBotColor(body.color)) return { error: 'Unknown bot color' };
    out.color = body.color;
  }
  return out;
}
