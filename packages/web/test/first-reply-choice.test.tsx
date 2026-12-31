/**
 * The first reply's model and thinking (v0.8.7), for each agent that can send
 * one: its own live options, what is in force, and what the Host takes of the
 * chosen model when no thinking is chosen. The options have the form of the agents' connectors
 * (fixtures/first-reply-offers.json; Antigravity's were written by its connector).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ConfigOption } from '@gian/shared';
import { botSessionConfig, quickest, thinkingName } from '../src/assistants/bot-session-config.js';
import { __resetBotsStoreForTests, refreshBots, useBots } from '../src/bots/bots-store.js';
import { resetQuickRepliesForTests } from '../src/bots/quick-replies.js';
import { GearFirstReply } from '../src/botsv8/GearFirstReply.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { MenuProvider } from '../src/ui/index.js';
import recorded from './fixtures/answer-requests.json' with { type: 'json' };
import offers from './fixtures/first-reply-offers.json' with { type: 'json' };
import { choose, optionsOf } from './select.js';
import { mockFetch } from './setup.js';

type Raw = Record<string, unknown>;
type Offer = { list: { catalogRevision: string; configOptions: Raw[] }; resolve: Record<string, Raw> };
const AGENTS: Record<string, { provider: string; name: string }> = {
  claude: { provider: 'claude', name: 'Claude Code' }, codex: { provider: 'codex', name: 'Codex' },
  agy: { provider: 'io.gian.antigravity', name: 'Antigravity' }, kimi: { provider: 'kimi', name: 'Kimi' }, grok: { provider: 'grok', name: 'Grok' },
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const offerOf = (agent: string) => (offers as unknown as Record<string, Offer>)[AGENTS[agent]!.provider]!;

/** The Host with one bot, and its agents. */
function host(agent: string, front: Raw = {}) {
  const at = {
    agent, front: { ...recorded.front.ready, ...front } as Raw, saves: [] as Raw[], asked: [] as string[], bots: 0, pathOn: true,
    /** Instead of what the agent tells. */
    tells: null as null | ((url: string, model?: string) => Response | Promise<Response> | null), refuse: false,
    /** What the Host says once the agent runs. */
    later: null as Raw | null,
  };
  mockFetch(async (input, init) => {
    const url = String(input), body = init?.body ? JSON.parse(String(init.body)) as Raw : undefined;
    const one = () => ({ id: 'b1', name: 'Scout', agentId: at.agent, front: { ...at.front, agentId: at.agent, provider: AGENTS[at.agent]!.provider } });
    if (url === '/api/pa/settings') return json({ ...recorded.settings.on, requestPathEnabled: at.pathOn });
    if (url === '/api/pa/bots') return json({ bots: [one()], agents: Object.entries(AGENTS).map(([id, { name }]) => ({ id, name, enabled: true })), enabled: true });
    if (url === '/api/pa/bots/b1' && init?.method === 'PATCH') {
      const { agentId, ...rest } = body!.front as Raw;
      at.saves.push(rest);
      if (at.refuse || (agentId && agentId !== at.agent)) return json({ error: 'pa: conflict' }, 409);
      Object.assign(at.front, rest);
      return json({ bot: one() });
    }
    if (url === '/api/pa/bots/b1') { at.bots += 1; if (at.later) Object.assign(at.front, at.later); return json({ bot: one(), events: [] }); }
    const proxy = /^\/api\/proxy\/([^/]+)\/(capabilities|catalog\/resolve)\?agent=(\w+)$/.exec(url);
    if (!proxy) return json({}, 404);
    const [, provider, what, of] = proxy, model = (body?.turnConfig as Raw | undefined)?.model as string | undefined;
    at.asked.push(`${of} ${what === 'capabilities' ? 'list' : model}`);
    expect(provider).toBe(AGENTS[of!]!.provider);
    const told = await at.tells?.(what!, model);
    if (told) return told;
    if (!(provider! in offers)) return json({ configOptions: [] });
    const { list, resolve } = offerOf(of!);
    // Codex's connector can't be asked for one model.
    if (what === 'capabilities') return json({ capabilities: Object.keys(resolve).length ? { 'catalog.resolve': 1 } : {}, ...list });
    return json({ ...resolve[model!], resolvedDefaults: { sessionConfig: {}, turnConfig: {} } });
  });
  return at;
}

function Gear() {
  const bot = useBots()?.[0];
  return bot ? <GearFirstReply bot={bot} /> : null;
}
const show = async (read = true) => {
  const page = render(<LocaleProvider locale="en"><MenuProvider><Gear /></MenuProvider></LocaleProvider>);
  await screen.findByTestId('gear-first-reply');
  if (read) await waitFor(() => expect(document.body.textContent).not.toContain('Loading…'));
  return page;
};
const list = (what: 'model' | 'effort') => screen.getByTestId(`gear-first-reply-${what}`);
const labels = (what: 'model' | 'effort') => optionsOf(list(what)).map(option => option.label);
const note = () => screen.getByTestId('gear-first-reply-note').textContent;
const pick = async (what: 'model' | 'effort', option: string) => {
  choose(list(what), option);
  await waitFor(() => expect(screen.getByTestId('gear-first-reply-select')).toBeDisabled());
  await waitFor(() => expect(screen.getByTestId('gear-first-reply-select')).toBeEnabled());
};
const STRICT = 'can do nothing else while it writes this reply.';

beforeEach(() => { resetQuickRepliesForTests(); __resetBotsStoreForTests(); clearComposerCapabilityCaches(); });

describe('what can be chosen', () => {
  it.each([
    ['claude', ['Sonnet', 'Opus', 'Opus (1M context)', 'Haiku'], ['Low (default)', 'Low', 'Medium', 'High'], 'It uses the agent’s default model with low thinking.'],
    ['codex', ['GPT-5.5', 'GPT-5.5 mini'], ['Low (default)', 'Low', 'Medium', 'High', 'Extra High'], 'It uses the agent’s default model with low thinking.'],
    ['agy', ['Gemini 3.1 Pro', 'Gemini 3 Flash', 'Gemini 2.5 Flash', 'Gemini 2.5 Flash (High)'], ['Low (default)', 'Low', 'High'], 'It uses the agent’s default model with low thinking.'],
    ['kimi', ['Kimi K2.5', 'Kimi K3', 'Kimi Lite'], ['Off (default)', 'On', 'Off'], 'It uses the agent’s default model with thinking off.'],
  ])('%s: its own models and thinking, and the default says what is taken', async (agent, models, thinking, uses) => {
    const at = host(agent);
    await show();
    expect(labels('model')).toEqual(['The agent’s default', ...models]);
    expect(labels('effort')).toEqual(thinking);
    expect(note()).toBe(`Gian makes sure that ${AGENTS[agent]!.name} ${STRICT} ${uses}`);
    expect(at.saves).toEqual([]);
    expect(at.asked).toEqual([`${agent} list`]);
  });

  it('nothing for an agent that can’t', async () => {
    const at = host('grok', { stateReason: 'unsupported_agent', enforcement: '' });
    await show();
    expect(screen.queryByTestId('gear-first-reply-model')).toBeNull();
    expect(screen.queryByTestId('gear-first-reply-effort')).toBeNull();
    expect(note()).toBe('Grok can’t do this, so only the answer comes. Choose Claude Code, Codex, Antigravity or Kimi as the agent to use it.');
    expect(at.asked).toEqual([]);
  });

  it('nothing where the Host isn’t started for first replies, and the agent isn’t started for it', async () => {
    const at = host('codex', { stateReason: 'request_path_disabled', model: 'gpt-5.5-mini' });
    at.pathOn = false;
    await show();
    expect(screen.queryByTestId('gear-first-reply-model')).toBeNull();
    expect(screen.queryByTestId('gear-first-reply-effort')).toBeNull();
    expect(note()).not.toMatch(/It uses/);
    expect(at.asked).toEqual([]);
  });

  it('the thinking is that of the chosen model, by name', async () => {
    const at = host('claude', { model: 'opus', effort: 'xhigh' });
    await show();
    expect(list('model')).toHaveTextContent('Opus');
    expect(list('effort')).toHaveTextContent('Extra High');
    expect(labels('effort')).toEqual(['Low (default)', 'Low', 'Medium', 'High', 'Extra High', 'Max']);
    expect(note()).toBe(`Gian makes sure that Claude Code ${STRICT} It uses Opus with extra high thinking.`);
    expect(at.asked).toEqual(['claude list', 'claude opus']);
  });

  it.each([
    ['agy', 'gemini-3-flash', ['Medium (default)', 'Medium', 'High'], 'It uses Gemini 3 Flash with medium thinking.'],
    ['kimi', 'kimi-k3', ['Low (default)', 'Low', 'High', 'Max'], 'It uses Kimi K3 with low thinking.'],
    ['claude', 'opus[1m]', ['Low (default)', 'Low', 'Medium', 'High', 'Extra High', 'Max'], 'It uses Opus (1M context) with low thinking.'],
  ])('%s, %s: nothing chosen is the quickest level of that model, not of the default one', async (agent, model, thinking, uses) => {
    host(agent, { model });
    await show();
    expect(labels('effort')).toEqual(thinking);
    expect(list('effort')).toHaveTextContent(thinking[0]!);
    expect(note()).toBe(`Gian makes sure that ${AGENTS[agent]!.name} ${STRICT} ${uses}`);
  });

  it.each([['claude', 'haiku', 'Haiku'], ['kimi', 'kimi-lite', 'Kimi Lite']])('%s, %s: no thinking list for a model without it, and none is named', async (agent, model, name) => {
    host(agent, { model });
    await show();
    expect(screen.queryByTestId('gear-first-reply-effort')).toBeNull();
    expect(note()).toBe(`Gian makes sure that ${AGENTS[agent]!.name} ${STRICT} It uses ${name}.`);
    expect(screen.queryByTestId('gear-first-reply-reset')).toBeNull();
  });

  it('an agent that can’t be asked for one model: the levels it tells for all, as the Host takes them', async () => {
    const at = host('kimi', { model: 'kimi-k3' });
    at.tells = what => (what === 'capabilities' ? json({ capabilities: {}, ...offerOf('kimi').list }) : null);
    await show();
    expect(labels('effort')).toEqual(['Off (default)', 'On', 'Off']);
    expect(note()).toMatch(/It uses Kimi K3 with thinking off\.$/);
    expect(at.asked).toEqual(['kimi list']);
  });

  it('a level that is the default anyway, but chosen, is shown as chosen', async () => {
    const at = host('agy', { model: 'gemini-3-flash', effort: 'medium' });
    await show();
    expect(list('effort').textContent).toMatch(/^Medium$/);
    expect(note()).toMatch(/It uses Gemini 3 Flash with medium thinking\.$/);
    await pick('effort', 'Medium (default)');
    expect(at.saves).toEqual([{ effort: '' }]);
    expect(list('effort')).toHaveTextContent('Medium (default)');
  });

  it('keeps the alias that v0.8.6 offered', async () => {
    const at = host('claude', { model: 'haiku' });
    const { list: told } = offerOf('claude');
    at.tells = () => json({ ...told, configOptions: told.configOptions.map(option => (option.id === 'model' ? { ...option, choices: (option.choices as Raw[]).filter(choice => choice.value !== 'haiku') } : option)) });
    await show();
    expect(list('model')).toHaveTextContent('Haiku');
    expect(note()).toMatch(/It uses Haiku\.$/);
  });

  it('is said before the first try too, and not while nothing can come', async () => {
    host('codex', { stateReason: 'unverified', enforcement: '', model: 'gpt-5.5-mini', effort: 'high' });
    const page = await show();
    expect(note()).toBe('Not tried yet: your next message shows whether Codex can do this. The answer comes either way. It uses GPT-5.5 mini with high thinking.');
    page.unmount();
    resetQuickRepliesForTests(); __resetBotsStoreForTests();
    host('codex', { stateReason: 'paused' });
    await show();
    expect(note()).toBe('Scout is paused. First replies come again once you resume it.');
  });
});

describe('a choice', () => {
  it('saves the model alone and keeps a thinking that the new one has', async () => {
    const at = host('claude', { model: 'opus', effort: 'high' });
    await show();
    await pick('model', 'sonnet');
    expect(at.saves).toEqual([{ model: 'sonnet' }]);
    expect(list('effort')).toHaveTextContent('High');
    await pick('effort', 'medium');
    expect(at.saves[1]).toEqual({ effort: 'medium' });
    await pick('effort', 'Low (default)');
    await pick('model', 'The agent’s default');
    expect(at.saves.slice(2)).toEqual([{ effort: '' }, { model: '' }]);
    expect(note()).toMatch(/It uses the agent’s default model with low thinking\.$/);
  });

  it('takes back a thinking that the new model doesn’t have, in one save, and says so', async () => {
    const at = host('claude', { model: 'opus', effort: 'xhigh' });
    await show();
    await pick('model', 'sonnet');
    expect(at.saves).toEqual([{ model: 'sonnet', effort: '' }]);
    expect(note()).toMatch(/It uses Sonnet with low thinking\. The thinking you chose before \(“Extra High”\) isn’t there for Sonnet, so it is back on its default\.$/);
    await pick('effort', 'medium');
    expect(note()).not.toMatch(/chose before/);
  });

  it('leaves the thinking alone when the agent doesn’t tell the new model’s', async () => {
    const at = host('claude', { model: 'opus', effort: 'high' });
    await show();
    at.tells = () => json({ error: 'agent proxy not connected' }, 503);
    await pick('model', 'sonnet');
    expect(at.saves).toEqual([{ model: 'sonnet' }]);
    expect(at.front.effort).toBe('high');
    expect(note()).not.toMatch(/chose before/);
  });

  it('a model of Antigravity that carries its thinking: no list, and one save clears the one before', async () => {
    const at = host('agy', { model: 'gemini-3.1-pro', effort: 'high' });
    await show();
    await pick('model', 'gemini-2.5-flash-high');
    expect(at.saves).toEqual([{ model: 'gemini-2.5-flash-high', effort: '' }]);
    expect(screen.queryByTestId('gear-first-reply-effort')).toBeNull();
    expect(note()).toBe(`Gian makes sure that Antigravity ${STRICT} It uses Gemini 2.5 Flash (High). How much it thinks is part of that model.`);
  });

  it('the default stays the default with every model, and stores no level', async () => {
    for (const [agent, model, uses] of [['agy', 'gemini-3-flash', 'Gemini 3 Flash with medium thinking'], ['kimi', 'kimi-k3', 'Kimi K3 with low thinking'], ['kimi', 'kimi-lite', 'Kimi Lite'], ['claude', 'opus[1m]', 'Opus (1M context) with low thinking']] as const) {
      resetQuickRepliesForTests(); __resetBotsStoreForTests();
      const at = host(agent), page = await show();
      await pick('model', model);
      expect(note()!.endsWith(` It uses ${uses}.`), note()!).toBe(true);
      await pick('model', 'The agent’s default');
      expect(at.saves).toEqual([{ model }, { model: '' }]);
      expect(note()).not.toMatch(/chose before/);
      page.unmount();
    }
  });

  it('is never sent for another agent', async () => {
    const at = host('claude');
    await show();
    at.agent = 'codex'; // another window
    choose(list('model'), 'opus');
    await screen.findByTestId('gear-first-reply-error');
    expect(at.front.model).toBe('');
    await waitFor(() => expect(at.asked).toContain('codex list'));
    await waitFor(() => expect(list('model')).toBeEnabled());
    expect(labels('model')).toEqual(['The agent’s default', 'GPT-5.5', 'GPT-5.5 mini']);
  });

  it('stays as it was when the Host refuses, and says no more than that', async () => {
    const at = host('claude', { model: 'opus', effort: 'xhigh' });
    await show();
    at.refuse = true;
    choose(list('model'), 'sonnet');
    await screen.findByTestId('gear-first-reply-error');
    expect(list('model')).toHaveTextContent('Opus');
    expect(note()).not.toMatch(/chose before/);
  });
});

describe('what doesn’t work is said', () => {
  it('a choice that the agent no longer offers stays in the list, whether the Host noticed or not', async () => {
    for (const [front, model, thinking] of [[{ model: 'claude-old', effort: '' }, 'claude-old', 'Low (default)'], [{ model: 'sonnet', effort: 'max' }, 'Sonnet', 'Max']] as const) {
      for (const stateReason of ['', 'invalid_settings', 'agent_mismatch']) {
        resetQuickRepliesForTests(); __resetBotsStoreForTests();
        host('claude', { ...front, stateReason });
        const page = await show();
        expect(list('model')).toHaveTextContent(model);
        expect(list('effort')).toHaveTextContent(thinking);
        expect(note()).toBe('Claude Code doesn’t offer the chosen model or thinking any more, so only the answer comes. Choose another one.');
        expect(screen.getByTestId('gear-first-reply-reset')).toBeEnabled();
        page.unmount();
      }
    }
  });

  it('and one click goes back to the default', async () => {
    const at = host('claude', { model: 'claude-old', effort: 'high' });
    await show();
    fireEvent.click(screen.getByTestId('gear-first-reply-reset'));
    await waitFor(() => expect(at.saves).toEqual([{ model: '', effort: '' }]));
    await waitFor(() => expect(note()).toMatch(/It uses the agent’s default model with low thinking\.$/));
  });

  it('asks the Host again when it judged before the agent ran', async () => {
    const at = host('claude', { model: 'opus', effort: 'high', stateReason: 'invalid_settings' });
    at.later = { stateReason: '' };
    let answer: () => void = () => undefined;
    const slow = new Promise<null>(done => { answer = () => done(null); });
    at.tells = () => slow;
    await show(false);
    expect(note()).toBe('Loading…');
    expect(screen.queryByTestId('gear-first-reply-reset')).toBeNull();
    answer();
    await waitFor(() => expect(note()).toMatch(/It uses Opus with high thinking\.$/));
    expect(at.bots).toBe(1);
  });

  it('and believes it when it says so again, without asking on and on', async () => {
    const at = host('claude', { model: 'opus', stateReason: 'invalid_settings' });
    await show();
    expect(note()).toMatch(/any more, so only the answer comes/);
    await act(async () => { await new Promise(done => { setTimeout(done, 30); }); });
    expect(at.bots).toBe(1);
  });

  it('an agent that tells nothing: the default alone, and why', async () => {
    for (const tells of [() => json({ error: 'agent proxy not connected' }, 503), () => json({ capabilities: {}, configOptions: [] })]) {
      resetQuickRepliesForTests(); __resetBotsStoreForTests(); clearComposerCapabilityCaches();
      host('kimi').tells = tells;
      const page = await show();
      expect(labels('model')).toEqual(['The agent’s default']);
      expect(labels('effort')).toEqual(['The agent’s default']);
      expect(note()).toMatch(/ It uses the agent’s default model\. Kimi hasn’t told Gian its models and thinking levels, so only the default can be chosen\. Open these settings again once Kimi runs\.$/);
      page.unmount();
    }
    resetQuickRepliesForTests(); __resetBotsStoreForTests(); clearComposerCapabilityCaches();
    // What the Host says of a saved choice while the agent doesn't run: the next message tries it.
    host('kimi', { model: 'kimi-k3', stateReason: 'unverified', enforcement: '' }).tells = () => json({ error: 'agent proxy not connected' }, 503);
    const page = await show();
    expect(note()).toMatch(/^Not tried yet: .* It uses kimi-k3\. Kimi hasn’t told Gian its models/);
    page.unmount();
    resetQuickRepliesForTests(); __resetBotsStoreForTests(); clearComposerCapabilityCaches();
    host('kimi', { model: 'kimi-k3', stateReason: 'invalid_settings' }).tells = () => json({ error: 'agent proxy not connected' }, 503);
    await show();
    expect(list('model')).toHaveTextContent('kimi-k3');
    expect(note()).toBe('Kimi hasn’t told Gian its models and thinking levels, so your choice can’t be checked and only the answer comes. Open these settings again once Kimi runs.');
  });

  it('reads an updated agent again', async () => {
    const at = host('kimi', { model: 'kimi-k3', effort: 'max' });
    let first = true;
    at.tells = what => { if (what === 'capabilities' || !first) return null; first = false; return json({ code: 'CONFLICT', error: 'catalog revision' }, 409); };
    await show();
    expect(note()).toMatch(/It uses Kimi K3 with max thinking\.$/);
    expect(at.asked).toEqual(['kimi list', 'kimi kimi-k3', 'kimi list', 'kimi kimi-k3']);
  });
});

it('shows the choices of the agent the bot has now, also when the one before answers late', async () => {
  const at = host('claude');
  let answer: () => void = () => undefined;
  const late = new Promise<Response>(done => { answer = () => done(json({ capabilities: {}, ...offerOf('claude').list })); });
  at.tells = () => (at.agent === 'claude' ? late : null);
  await show(false);
  expect(list('model')).toBeDisabled();
  at.agent = 'codex';
  await act(async () => { await refreshBots(); });
  await waitFor(() => expect(list('model')).toBeEnabled());
  await act(async () => { answer(); await late; });
  expect(labels('model')).toEqual(['The agent’s default', 'GPT-5.5', 'GPT-5.5 mini']);
});

describe('the names', () => {
  it('are the same in the bot’s own Model and Thinking', () => {
    const own = botSessionConfig({ id: 's', executor: 'claude', agent_id: 'claude', model: 'opus', thinking_effort: 'xhigh', approval_mode: null, service_tier: null, executor_config: { schemaVersion: 1, values: {} } },
      [{ ...offerOf('claude').resolve.opus!.configOptions as never as ConfigOption[] }].flatMap(options => Object.values(options)).map(option => ({ ...option, role: option.id })), [], [], key => key);
    expect(own.thinking.choices.map(choice => choice.label)).toEqual(['Low', 'Medium', 'High', 'Extra High', 'Max']);
    expect(own.model.choices.map(choice => choice.label)).toEqual(['Sonnet', 'Opus', 'Opus (1M context)', 'Haiku']);
    expect(thinkingName('on', 'On')).toBe('On');
    expect(thinkingName('high', 'Deep')).toBe('Deep');
  });

  it('the quickest level is found in the Host’s order', () => {
    expect([['high', 'low'], ['on', 'off'], ['none', 'minimal'], ['medium', 'minimal'], ['max', 'xhigh', 'high'], ['on', 'max'], ['deep', 'deeper'], []].map(quickest))
      .toEqual(['low', 'off', 'none', 'minimal', 'high', 'max', 'deep', null]);
  });
});
