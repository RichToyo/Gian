/**
 * Quick first replies (v0.8.6): the setting for all bots in Settings › Chat,
 * and one bot's own choice in its gear. Two choices, off unless somebody
 * turns it on, and nothing but what the Host says of how strictly an agent
 * keeps to it. The Host's answers are recorded (fixtures/answer-requests.json).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BotView } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests, useBots } from '../src/bots/bots-store.js';
import { parseQuickReplySettings, quickRepliesChanged, resetQuickRepliesForTests } from '../src/bots/quick-replies.js';
import { QuickReplySetting } from '../src/bots/QuickReplySetting.js';
import { GearFirstReply } from '../src/botsv8/GearFirstReply.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { MenuProvider } from '../src/ui/index.js';
import recorded from './fixtures/answer-requests.json' with { type: 'json' };
import { choose, optionsOf } from './select.js';
import { mockFetch } from './setup.js';

type Raw = Record<string, unknown>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const { off, on } = recorded.settings;
const { front } = recorded;

/** The Host: its setting for all bots, one bot, and what was saved. */
function host({ settings = off as Raw, bot = front.follows as Raw | null, agent = {} as Raw, refuse = false } = {}) {
  const state = { settings, bot, saves: [] as unknown[], reads: 0, refuse };
  mockFetch(async (input, init) => {
    const url = String(input), body = init?.body ? JSON.parse(String(init.body)) as Raw : undefined;
    if (url === '/api/pa/settings' && init?.method === 'PUT') {
      state.saves.push(body);
      if (state.refuse) return json({ error: 'invalid JSON body' }, 400);
      state.settings = { ...state.settings, pa_front_mode: body!.pa_front_mode, quickReplies: body!.pa_front_mode === 'ack' };
      return json(state.settings);
    }
    if (url === '/api/pa/settings') { state.reads += 1; return json(state.settings); }
    const one = () => ({ id: 'b1', name: 'Scout', agentId: 'claude', paused: false, ...(state.bot && { front: state.bot }) });
    if (url === '/api/pa/bots') return json({ bots: [one()], agents: [{ id: 'claude', name: 'Claude Code', enabled: true, defaults: { model: 'opus' }, ...agent }], enabled: true });
    if (url === '/api/pa/bots/b1' && init?.method === 'PATCH') {
      state.saves.push(body);
      if (state.refuse) return json({ error: 'pa: conflict: unknown quick reply model' }, 409);
      // As the real Host: null follows the setting for all, no mode at all leaves both as they are.
      const { mode, ...rest } = body!.front as Raw;
      state.bot = { ...front.own, ...state.bot, ...rest, ...(mode === null ? { mode: state.settings.pa_front_mode, override: false } : mode ? { mode, override: true } : {}) };
      return json({ bot: one() });
    }
    if (url === '/api/pa/bots/b1') return json({ bot: one(), events: [] });
    return json({}, 404);
  });
  return state;
}

function Gear() {
  const bot = useBots()?.[0];
  return bot ? <><p data-testid="bot">{bot.name}</p><GearFirstReply bot={bot} /></> : null;
}
const show = (what: 'gear' | 'settings') => render(<LocaleProvider locale="en"><MenuProvider>{what === 'gear' ? <Gear /> : <QuickReplySetting />}</MenuProvider></LocaleProvider>);
const settle = () => act(async () => { await new Promise(done => { setTimeout(done, 0); }); });
const toggle = () => screen.queryByRole('switch', { name: 'Quick first reply' });
const select = () => screen.getByTestId('gear-first-reply-select') as HTMLButtonElement;
const note = () => screen.getByTestId('gear-first-reply-note').textContent;

/** A page that has read nothing yet. */
const fresh = () => { resetQuickRepliesForTests(); __resetBotsStoreForTests(); };
beforeEach(fresh);

describe('the setting for all bots', () => {
  it('is off until somebody turns it on, and saves the mode alone', async () => {
    const at = host();
    show('settings');
    await waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()).not.toBeChecked();
    expect(toggle()).toHaveAccessibleDescription(/works on the answer, but only in your direct messages and in private channels with just you and that bot\./);
    expect(at.saves).toEqual([]);
    fireEvent.click(toggle()!);
    await waitFor(() => expect(toggle()).toBeEnabled());
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle()!);
    await waitFor(() => expect(at.saves).toEqual([{ pa_front_mode: 'ack' }, { pa_front_mode: 'off' }]));
    await waitFor(() => expect(toggle()).toBeEnabled());
    expect(toggle()).not.toBeChecked();
    expect(at.reads).toBe(1);
  });

  it('stays as it is when the Host refuses, and says so', async () => {
    host({ refuse: true });
    show('settings');
    await waitFor(() => expect(toggle()).not.toBeNull());
    fireEvent.click(toggle()!);
    await screen.findByText("Couldn't save. Try again.");
    expect(toggle()).not.toBeChecked();
  });

  it('follows another window', async () => {
    const at = host();
    show('settings');
    await waitFor(() => expect(toggle()).not.toBeNull());
    at.settings = on;
    await act(async () => { await quickRepliesChanged(); });
    expect(toggle()).toBeChecked();
  });

  it('is not there on an older Host, on one that is not started for it, or with a mode this version has no name for', async () => {
    for (const settings of [{ workerStallMinutes: 15 }, { ...off, requestPathEnabled: false }, { ...on, pa_front_mode: 'answer' }]) {
      fresh();
      const at = host({ settings });
      const page = show('settings');
      await waitFor(() => expect(at.reads).toBe(1));
      await settle();
      expect(toggle()).toBeNull();
      page.unmount();
    }
    expect(parseQuickReplySettings({ ...on, pa_front_mode: 'answer' })).toBeNull();
  });

  it('left on where it does nothing, it says so and can be turned off', async () => {
    const at = host({ settings: { ...on, requestPathEnabled: false } });
    show('settings');
    await screen.findByText(/Nothing comes of it: this Gian was started without quick first replies/);
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle()!);
    await waitFor(() => expect(at.saves).toEqual([{ pa_front_mode: 'off' }]));
    await waitFor(() => expect(toggle()).toBeNull());
  });
});

describe('one bot’s own choice', () => {
  const open = async (bot: Raw | null, more: Parameters<typeof host>[0] = {}) => {
    const at = host({ bot, ...more });
    show('gear');
    await screen.findByTestId('bot');
    await settle();
    return at;
  };

  it('follows the setting for all, takes a choice of its own and goes back; nothing is saved by looking', async () => {
    const at = await open(front.follows);
    const offered = () => optionsOf(select()).map(option => option.label);
    expect(select()).toHaveTextContent('Default (off)');
    expect(offered()).toEqual(['Default (off)', 'On', 'Off']);
    expect(screen.queryByTestId('gear-first-reply-note')).toBeNull();
    expect(screen.getByTestId('gear-first-reply')).toHaveTextContent('Default follows Settings › Chat.');
    choose(select(), 'default');
    expect(at.saves).toEqual([]);
    for (const [option, label] of [['ack', 'On'], ['off', 'Off'], ['default', 'Default (off)']] as const) {
      choose(select(), option);
      expect(select()).toHaveTextContent(label);
      await waitFor(() => expect(select()).toBeEnabled());
      expect(select()).toHaveTextContent(label);
      expect(offered()).toEqual(['Default (off)', 'On', 'Off']);
    }
    expect(at.saves).toEqual([{ front: { mode: 'ack' } }, { front: { mode: 'off' } }, { front: { mode: null } }]);
    expect(at.bot).toMatchObject({ mode: 'off', override: false });
  });

  it('tells its own On from a default that is on, and goes back to it with its model', async () => {
    const at = await open(front.model, { settings: on });
    expect(select()).toHaveTextContent(/^On/);
    choose(select(), 'ack');
    expect(at.saves).toEqual([]);
    choose(select(), 'default');
    await waitFor(() => expect(at.saves).toEqual([{ front: { mode: null } }]));
    await waitFor(() => expect(select()).toBeEnabled());
    expect(select()).toHaveTextContent('Default (on)');
    expect(screen.getByTestId('gear-first-reply-model')).toHaveTextContent('Haiku');
    expect(at.bot).toMatchObject({ mode: 'ack', override: false, model: 'haiku', effort: 'low' });
  });

  it('promises what the Host reports of the agent, and nothing else', async () => {
    // The same agent and the same mode: three promises.
    const words: string[] = [];
    for (const enforcement of ['strict', 'best_effort', '']) {
      fresh();
      host({ bot: { ...front.ready, enforcement } });
      const page = show('gear');
      words.push((await screen.findByTestId('gear-first-reply-note')).textContent!);
      page.unmount();
    }
    expect(words).toEqual([
      'Gian makes sure that Claude Code can do nothing else while it writes this reply.',
      'Claude Code is told to do nothing else while it writes this reply. Gian can’t rule out that it does.',
      'It isn’t known how strictly Claude Code keeps to this one reply.',
    ]);
  });

  it('has a sentence of its own for each reason, and none of them a code', async () => {
    const reasons = ['request_path_disabled', 'unsupported_agent', 'paused', 'agent_mismatch', 'invalid_settings', 'unverified', 'ineligible_proxy', 'reason_of_a_later_host'];
    const words: string[] = [];
    for (const stateReason of reasons) {
      fresh();
      host({ bot: { ...front.own, stateReason }, settings: { ...on, requestPathEnabled: stateReason !== 'request_path_disabled' } });
      const page = show('gear');
      words.push((await screen.findByTestId('gear-first-reply-note')).textContent!);
      page.unmount();
    }
    expect(new Set(words).size).toBe(reasons.length);
    for (const sentence of words) expect(sentence).not.toMatch(/_|\{|bots8|\b(front|ack|proxy|epoch)\b/i);
  });

  it('cannot be turned on with an agent that can’t, and says which can', async () => {
    const at = await open({ ...front.own, stateReason: 'unsupported_agent', provider: 'gemini' });
    expect(optionsOf(select()).map(option => option.disabled)).toEqual([false, true, false]);
    choose(select(), 'ack');
    expect(at.saves).toEqual([]);
    choose(select(), 'default');
    await waitFor(() => expect(at.saves).toEqual([{ front: { mode: null } }]));
  });

  it('says that an agent is turned off, when that is it', async () => {
    await open({ ...front.own, stateReason: 'unsupported_agent' }, { agent: { enabled: false } });
    expect(note()).toBe('Claude Code is turned off. Turn it on under Agents, or choose another agent.');
  });

  it('lets a model and a thinking level be chosen only where the Host takes one', async () => {
    const at = await open(front.model);
    expect(optionsOf(screen.getByTestId('gear-first-reply-model')).map(option => option.value)).toEqual(['', 'haiku', 'opus']);
    expect(optionsOf(screen.getByTestId('gear-first-reply-effort')).map(option => option.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
    choose(screen.getByTestId('gear-first-reply-model'), '');
    await waitFor(() => expect(at.saves).toEqual([{ front: { model: '' } }]));
    expect(at.bot).toMatchObject({ mode: 'ack', override: true });
  });

  it('takes them from a bot that follows a default that is on, and the bot goes on following', async () => {
    const at = await open({ ...front.ready, override: false }, { settings: on });
    expect(select()).toHaveTextContent('Default (on)');
    choose(screen.getByTestId('gear-first-reply-model'), 'haiku');
    expect(select()).toHaveTextContent('Default (on)');
    await waitFor(() => expect(select()).toBeEnabled());
    choose(screen.getByTestId('gear-first-reply-effort'), 'low');
    await waitFor(() => expect(at.saves).toEqual([{ front: { model: 'haiku' } }, { front: { effort: 'low' } }]));
    await waitFor(() => expect(select()).toBeEnabled());
    expect(select()).toHaveTextContent('Default (on)');
    expect(at.bot).toMatchObject({ override: false, model: 'haiku', effort: 'low' });
  });

  it('says what the other agents use instead', async () => {
    await open({ ...front.ready, provider: 'codex', enforcement: 'best_effort', model: 'gpt-mini', effort: 'low' }, { agent: { name: 'Codex' } });
    expect(note()).toMatch(/It uses gpt-mini with low thinking\.$/);
    expect(screen.queryByTestId('gear-first-reply-model')).toBeNull();
    expect(screen.queryByTestId('gear-first-reply-effort')).toBeNull();
  });

  it('chooses no model for a bot that is off, by itself or by default', async () => {
    for (const bot of [front.ownOff, front.follows]) {
      fresh();
      host({ bot });
      const page = show('gear');
      await screen.findByTestId('gear-first-reply');
      expect(screen.queryByTestId('gear-first-reply-model')).toBeNull();
      page.unmount();
    }
  });

  it('goes back to the agent’s default model, and a bot that follows goes on following', async () => {
    for (const override of [true, false]) {
      fresh();
      const at = host({ bot: { ...front.model, stateReason: 'invalid_settings', override }, settings: on });
      const page = show('gear');
      fireEvent.click(await screen.findByTestId('gear-first-reply-reset'));
      await waitFor(() => expect(at.saves).toEqual([{ front: { model: '', effort: '' } }]));
      await waitFor(() => expect(select()).toBeEnabled());
      expect(select()).toHaveTextContent(override ? /^On/ : 'Default (on)');
      expect(at.bot).toMatchObject({ override, model: '', effort: '' });
      page.unmount();
    }
  });

  it('is not offered for a bot that is off, whatever its settings', async () => {
    await open({ ...front.ownOff, stateReason: 'invalid_settings' });
    expect(screen.queryByTestId('gear-first-reply-reset')).toBeNull();
    expect(screen.queryByTestId('gear-first-reply-note')).toBeNull();
  });

  it('stays as it was when the Host refuses, and says so', async () => {
    for (const [bot, option, label] of [[front.follows, 'ack', 'Default (off)'], [front.own, 'default', /^On/]] as const) {
      fresh();
      const at = host({ bot, refuse: true });
      const page = show('gear');
      await screen.findByTestId('gear-first-reply');
      choose(select(), option);
      await screen.findByTestId('gear-first-reply-error');
      expect(at.saves).toHaveLength(1);
      await waitFor(() => expect(select()).toHaveTextContent(label));
      page.unmount();
    }
  });

  it('is not there on an older Host or one that is not started for it, unless it is on', async () => {
    const hidden = async (bot: Raw | null, settings: Raw) => {
      fresh();
      host({ bot, settings });
      const page = show('gear');
      await screen.findByTestId('bot');
      await settle();
      const there = screen.queryByTestId('gear-first-reply') === null;
      page.unmount();
      return there;
    };
    const notStarted = { ...off, requestPathEnabled: false };
    expect(await hidden(null, { workerStallMinutes: 15 })).toBe(true);
    expect(await hidden({ ...front.follows, stateReason: 'request_path_disabled' }, notStarted)).toBe(true);
    expect(await hidden({ ...front.own, stateReason: 'request_path_disabled' }, notStarted)).toBe(false);
  });
});

// The type a bot carries is the recorded one.
const _shape: Omit<NonNullable<BotView['front']>, 'mode'> = front.ready;
void _shape;
