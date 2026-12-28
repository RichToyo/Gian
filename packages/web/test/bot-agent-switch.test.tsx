/**
 * Another agent for a bot (v0.8.5, `features.agentSwitch`), as the Host tells
 * it: `agentId` is the new one at once, `pendingAgentId` is there until the
 * bot's conversation is the new agent's. So the page says what it runs on now
 * and what comes next, also after a restart, and leads back. What the bot is
 * told meanwhile is kept, and says so where it was written.
 */
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Session } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadHostCapabilities } from '../src/api.js';
import { pendingBotMessages } from '../src/bots/BotConversation.js';
import type { BotDetail, BotEvent, BotView } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests, invalidateBot, refreshBots, useBots } from '../src/bots/bots-store.js';
import { heldMessages, useBotAgentNowName } from '../src/botsv8/agent-now.js';
import { AgentSwitch } from '../src/botsv8/GearRuntime.js';
import type { ConversationMessage } from '../src/conversations/shared-types.js';
import { useHeldMessages } from '../src/conversations/use-held-messages.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionDirectoryContext } from '../src/presentation/session-directory.js';
import { MenuProvider } from '../src/ui/index.js';
import { choose } from './select.js';
import { mockFetch } from './setup.js';

const AGENTS = [{ id: 'claude', name: 'Claude Code', canRunBots: 'yes' }, { id: 'codex', name: 'Codex', canRunBots: 'yes' }, { id: 'gemini', name: 'Gemini CLI', canRunBots: 'yes' }];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** One bot on a Host, as the Go Host answers. `sent`: what it was asked to change. */
function host({ can = true, refuse = false }: { can?: boolean; refuse?: boolean } = {}) {
  const sent: unknown[] = [];
  const state = {
    sent, events: [] as unknown[], reads: 0, asked: new Set<string>(),
    bot: { id: 'b1', name: 'Scout', agentId: 'claude', sessionId: 's1', workspaceId: null, paused: false } as unknown as BotView,
    /** The next turn starts: the conversation is the new agent's. */
    turn() { const { pendingAgentId: _next, ...bot } = state.bot; state.bot = { ...bot, sessionId: 's2' }; },
  };
  mockFetch(async (input, init) => {
    const url = String(input);
    state.asked.add(url);
    if (url === '/api/capabilities') return json({ features: { agentLaunch: true, themeSkins: true, ...(can && { agentSwitch: true }) } });
    if (url === '/api/pa/bots') return json({ bots: [state.bot], agents: AGENTS, enabled: true });
    if (url === '/api/pa/bots/b1' && init?.method === 'PATCH') {
      const { agentId } = JSON.parse(String(init.body)) as { agentId: string };
      sent.push(JSON.parse(String(init.body)));
      if (refuse) return json({ error: 'agent cannot run bots' }, 400);
      const { pendingAgentId: _old, ...bot } = state.bot;
      state.bot = { ...bot, agentId, ...(agentId !== 'claude' && { pendingAgentId: agentId }) };
      return json({ bot: state.bot, agentId, effective: 'next-turn' });
    }
    if (url === '/api/pa/bots/b1') { state.reads += 1; return json({ bot: state.bot, events: state.events }); }
    return json({}, 404);
  });
  return state;
}

const sessions: Record<string, Partial<Session>> = { s1: { id: 's1', agent_id: 'claude' }, s2: { id: 's2', agent_id: 'codex' } };
const App = ({ children }: { children: ReactNode }) => (
  <LocaleProvider locale="en"><MenuProvider>
    <SessionDirectoryContext.Provider value={{ find: id => sessions[id] as Session | undefined, open: vi.fn() }}>{children}</SessionDirectoryContext.Provider>
  </MenuProvider></LocaleProvider>
);
function Page() {
  const bot = useBots()?.[0];
  return bot ? <><AgentSwitch bot={bot} /><p data-testid="runs-on"><NowName bot={bot} /></p></> : null;
}
function NowName({ bot }: { bot: BotView }) { return <>{useBotAgentNowName(bot)}</>; }

beforeEach(() => { __resetBotsStoreForTests(); __resetFeedback(); });

const open = async () => {
  render(<App><Page /></App>);
  await screen.findByTestId('gear-agent');
};
const select = () => screen.getByTestId('gear-agent-select') as HTMLButtonElement;

describe('another agent for a bot', () => {
  it('comes with the next turn, and says what it runs on until then', async () => {
    const bot = host();
    await open();
    choose(select(), 'codex');
    await waitFor(() => expect(screen.queryByTestId('gear-agent-gated')).toBeNull());
    expect(screen.getByTestId('gear-agent-note')).toHaveTextContent('What you write while the turn is still running waits for Codex.');
    fireEvent.click(screen.getByTestId('gear-agent-apply'));
    await waitFor(() => expect(screen.getByTestId('gear-agent-pending')).toHaveTextContent('Next turn: Codex'));
    expect(bot.sent).toEqual([{ agentId: 'codex' }]);
    expect(select().value).toBe('claude');
    expect(screen.getByTestId('runs-on')).toHaveTextContent('Claude Code');
    fireEvent.click(select());
    expect(screen.getByTestId('option-claude')).toHaveTextContent('Current');
    expect(screen.getByTestId('option-codex')).toHaveTextContent('Next turn');
    fireEvent.click(select());
    // The turn is over: nothing waits any more.
    bot.turn();
    act(() => invalidateBot('b1'));
    await waitFor(() => expect(screen.queryByTestId('gear-agent-pending')).toBeNull());
    expect(select().value).toBe('codex');
    expect(screen.getByTestId('runs-on')).toHaveTextContent('Codex');
  });

  it('stands there after a restart, with the way back', async () => {
    const bot = host();
    bot.bot = { ...bot.bot, agentId: 'codex', pendingAgentId: 'codex' };
    await open();
    expect(screen.getByTestId('gear-agent-pending')).toHaveTextContent('Next turn: Codex');
    fireEvent.click(await screen.findByRole('button', { name: 'Keep Claude Code' }));
    await waitFor(() => expect(screen.queryByTestId('gear-agent-pending')).toBeNull());
    expect(bot.sent).toEqual([{ agentId: 'claude' }]);
    expect(select().value).toBe('claude');
    expect(screen.queryByTestId('gear-agent-keep')).toBeNull();
  });

  it('can be changed once more before it came', async () => {
    const bot = host();
    bot.bot = { ...bot.bot, agentId: 'codex', pendingAgentId: 'codex' };
    await open();
    // The one that comes anyway is no change.
    choose(select(), 'codex');
    expect(screen.queryByTestId('gear-agent-note')).toBeNull();
    choose(select(), 'gemini');
    expect(screen.getByTestId('gear-agent-note')).toHaveTextContent('Claude Code’s native context doesn’t carry over.');
    await waitFor(() => expect(screen.getByTestId('gear-agent-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('gear-agent-apply'));
    await waitFor(() => expect(screen.getByTestId('gear-agent-pending')).toHaveTextContent('Next turn: Gemini CLI'));
    expect(bot.sent).toEqual([{ agentId: 'gemini' }]);
  });

  it('says why a change was refused, and changes nothing', async () => {
    host({ refuse: true });
    await open();
    choose(select(), 'codex');
    await waitFor(() => expect(screen.getByTestId('gear-agent-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('gear-agent-apply'));
    await waitFor(() => expect(getSnapshot().toasts.at(-1)).toMatchObject({ kind: 'error', message: expect.stringContaining('agent cannot run bots') }));
    expect(screen.queryByTestId('gear-agent-pending')).toBeNull();
    expect(screen.getByTestId('gear-agent-note')).toBeInTheDocument();
  });

  it('stays a preview on a Host that can’t', async () => {
    const bot = host({ can: false });
    await open();
    choose(select(), 'codex');
    await act(async () => { await refreshBots(); });
    expect(screen.getByTestId('gear-agent-gated')).toBeInTheDocument();
    expect(screen.getByTestId('gear-agent-note')).not.toHaveTextContent('waits for Codex');
    expect(screen.getByTestId('gear-agent-apply')).toBeDisabled();
    expect(bot.sent).toEqual([]);
  });
});

/** A message to the bot as the Go Host writes it out (`event_wire.go`): "bot.message" is only what it is called in its database. */
const event = (id: string, state: string, payload: Record<string, unknown>) => ({
  id, botId: 'b1', kind: 'message', source: 'user', turnSource: 'dm', createdAt: Date.parse('2026-12-26T09:00:00Z'), wake: true, jobId: null, error: null,
  key: payload.client_key ?? `delivery-${id}`, state, delivery: ['held_retry', 'sending'].includes(state) ? 'pending' : 'seen', seenAt: null,
  payload: { state: 'pending', delivery_state: state, delivery_id: `delivery-${id}`, channelKind: 'dm', ...payload },
});
const waits = { wait_for_idle: true };

describe('what the bot is told while the change waits', () => {
  const events = [
    event('e4', 'held_retry', { ...waits, text: 'From its page', client_key: 'web-1' }),
    event('e3', 'sending', { ...waits, text: 'Second', trigger_msg_id: 'm2' }),
    event('e2', 'delivered', { ...waits, text: 'Came', trigger_msg_id: 'm1' }),
    // Paused, not waiting for an agent.
    event('e1', 'held_paused', { text: 'Paused', trigger_msg_id: 'm0' }),
  ];

  it('is what the Host still has, oldest first', () => {
    expect(heldMessages({ events: events as unknown as BotEvent[] }).map(({ text, messageId, key }) => ({ text, messageId, key }))).toEqual([
      { text: 'Second', messageId: 'm2', key: null }, { text: 'From its page', messageId: null, key: 'web-1' },
    ]);
    expect(heldMessages(null)).toEqual([]);
  });

  it('stands on the bot’s page when it was written there, once', () => {
    const detail = { events } as unknown as BotDetail;
    expect(pendingBotMessages(detail, [{ key: 'web-1', text: 'From its page', at: 1, state: 'sent' }, { key: 'web-2', text: 'On its way', at: 2, state: 'sending' }])
      .map(({ key, state }) => `${key}:${state}`)).toEqual(['web-2:sending', 'web-1:held']);
  });

  const said = (state: string) => [{ id: 'm2', deliveries: [{ botId: 'b1', state }, { botId: 'far', state: 'accepted' }] }] as unknown as ConversationMessage[];

  it('is read for this Gian’s bots while a message is accepted and no more', async () => {
    const bot = host();
    bot.events = events;
    const { result, rerender } = renderHook(({ messages }) => useHeldMessages(messages, new Set(['b1'])), { initialProps: { messages: said('accepted') } });
    await waitFor(() => expect(result.current).toEqual(['m2:b1']));
    bot.events = [];
    act(() => invalidateBot('b1'));
    await waitFor(() => expect(result.current).toEqual([]));
    rerender({ messages: said('working') });
    const { reads } = bot;
    await act(async () => { invalidateBot('b1'); await Promise.resolve(); });
    expect(bot.reads).toBe(reads);
    expect([...bot.asked].filter(url => url.includes('/far'))).toEqual([]);
  });

  it('is not asked for on a Host that can’t', async () => {
    const bot = host({ can: false });
    await loadHostCapabilities();
    const { result } = renderHook(() => useHeldMessages(said('accepted'), new Set(['b1'])));
    await act(async () => { await refreshBots(); });
    expect(result.current).toEqual([]);
    expect(bot.reads).toBe(0);
  });
});
