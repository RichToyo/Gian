import { useSyncExternalStore } from 'react';

/**
 * Bot configuration the Host does not serve yet (M5.H2): switching a bot's
 * Primary Agent (Q22, Rev 3 §4). The switch takes effect on the bot's next
 * turn as a fresh native session; Memory, conversation history and
 * Automations stay. Today's Host has no agent-update operation, so the
 * default adapter reports `agentSwitch: false` and the Gear sheet only
 * previews what a switch would do — it never claims to have switched.
 * `createMockBotConfigApi()` implements the contract for tests and the
 * harness.
 */
export interface AgentSwitchResult {
  agentId: string;
  /** Always the next turn: a running turn is never interrupted (Q22). */
  effective: 'next-turn';
}

export interface BotConfigApi {
  /** The Host can switch a bot's Primary Agent (M5.H2). */
  readonly agentSwitch: boolean;
  switchAgent(botId: string, agentId: string): Promise<AgentSwitchResult>;
}

export const hostBotConfigApi: BotConfigApi = {
  agentSwitch: false,
  async switchAgent() {
    throw new Error('This Host cannot switch a bot’s Agent yet.');
  },
};

export function createMockBotConfigApi(options: { fail?: boolean } = {}): BotConfigApi & { switched: Array<{ botId: string; agentId: string }> } {
  const switched: Array<{ botId: string; agentId: string }> = [];
  return {
    agentSwitch: true,
    switched,
    async switchAgent(botId, agentId) {
      if (options.fail) throw new Error('The Host refused the switch.');
      switched.push({ botId, agentId });
      return { agentId, effective: 'next-turn' };
    },
  };
}

let api: BotConfigApi = hostBotConfigApi;
export function botConfigApi(): BotConfigApi { return api; }
export function configureBotConfigApi(next: BotConfigApi | null): void { api = next ?? hostBotConfigApi; emit(); }

// A switch the Host accepted but that has not reached a turn yet ("Next turn: Codex").
const pending = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;
function emit() { version += 1; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

export function setPendingAgent(botId: string, agentId: string | null): void {
  if (agentId) pending.set(botId, agentId); else pending.delete(botId);
  emit();
}

export function usePendingAgent(botId: string): string | null {
  useSyncExternalStore(subscribe, () => version, () => version);
  return pending.get(botId) ?? null;
}

export function useBotConfigApi(): BotConfigApi {
  useSyncExternalStore(subscribe, () => version, () => version);
  return api;
}

/** Tests. */
export function __resetBotConfigForTest(): void { pending.clear(); api = hostBotConfigApi; emit(); }
