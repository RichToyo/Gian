/**
 * A bot's own Thinking (v0.8.7): the levels of the bot's model, not of its
 * agent's default one, and the level that runs when none is chosen. The options
 * have the form of the agents' connectors (fixtures/first-reply-offers.json).
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Session } from '@gian/shared';
import { BotRuntimeSettings } from '../src/botsv8/GearRuntime.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { OperationDispatcherProvider } from '../src/operations/use-operations.js';
import { SessionDirectoryContext } from '../src/presentation/session-directory.js';
import offers from './fixtures/first-reply-offers.json' with { type: 'json' };
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { choose, optionsOf } from './select.js';
import { mockFetch } from './setup.js';

type Raw = Record<string, unknown>;
type Offer = { list: Raw; resolve: Record<string, Raw> };
const AGY = 'io.gian.antigravity';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The Host with one bot's session. As the Host does, a new model drops the saved level, once `confirm` is called. */
function open(executor: string, model: string | null, level: string | null = null) {
  const at = {
    session: sessionContractFixture({ id: 's1', executor: executor as Session['executor'], agent_id: 'a1', model, thinking_effort: level, approval_mode: 'ask' }),
    asked: [] as string[], sent: [] as unknown[][],
    /** Instead of what the agent tells. */
    tells: null as null | ((model?: string) => Response | Promise<Response> | null),
    show: (_change: Partial<Session> = {}) => {},
    confirm: () => at.show({ thinking_effort: null }),
  };
  mockFetch(async (input, init) => {
    const url = String(input), proxy = /^\/api\/proxy\/([^/]+)\/(capabilities|catalog\/resolve)\?agent=a1$/.exec(url);
    if (!proxy) return json({}, 404);
    const asked = (init?.body ? (JSON.parse(String(init.body)) as { turnConfig: Raw }).turnConfig.model : undefined) as string | undefined;
    at.asked.push(asked ?? 'list');
    const told = await at.tells?.(asked);
    if (told) return told;
    const offer = (offers as unknown as Record<string, Offer>)[proxy[1]!];
    if (!offer) return json({ configOptions: [] });
    if (!asked) return json({ capabilities: Object.keys(offer.resolve).length ? { 'catalog.resolve': 1 } : {}, ...offer.list });
    return json({ ...offer.resolve[asked], resolvedDefaults: { sessionConfig: {}, turnConfig: {} } });
  });
  const dispatcher = { dispatch: (name: string, input: Raw) => {
    at.sent.push([name, input.model ?? input.effort ?? null]);
    // It shows at once, until the Host confirms.
    at.show(name === 'session.setModel' ? { model: input.model as string } : { thinking_effort: input.effort as string | null });
  } } as unknown as OperationDispatcher;
  const tree = () => (
    <LocaleProvider locale="en">
      <SessionDirectoryContext.Provider value={{ find: id => (id === 's1' ? at.session : undefined), open: () => {} }}>
        <OperationDispatcherProvider dispatcher={dispatcher}><BotRuntimeSettings sessionId="s1" /></OperationDispatcherProvider>
      </SessionDirectoryContext.Provider>
    </LocaleProvider>
  );
  const page = render(tree());
  at.show = change => { at.session = { ...at.session, ...change }; act(() => page.rerender(tree())); };
  return at;
}
const model = () => screen.getByTestId('bot-settings-model');
const thinking = () => screen.queryByTestId('bot-settings-thinking');
const labels = () => optionsOf(thinking()!).map(option => option.label);
const gone = () => screen.queryByTestId('bot-settings-thinking-gone')?.textContent;
/** What the agent was asked for by now, one after the other. (Its models and modes come from the same list.) */
const read = (at: { asked: string[] }, ...asked: string[]) => waitFor(async () => { await act(async () => {}); expect(at.asked.filter((one, i) => one !== at.asked[i - 1])).toEqual(asked); });

beforeEach(() => clearComposerCapabilityCaches());

describe('a bot’s own thinking', () => {
  it.each([
    ['claude', 'opus', ['Low', 'Medium', 'High', 'Extra High', 'Max'], 'Medium'],
    ['claude', 'sonnet', ['Low', 'Medium', 'High'], 'Medium'],
    [AGY, 'gemini-3-flash', ['Medium', 'High'], 'Medium'],
    [AGY, 'gemini-3.1-pro', ['Low', 'High'], 'Low'],
    ['kimi', 'kimi-k3', ['Low', 'High', 'Max'], 'High'],
  ])('%s with %s: this model’s levels, and with none chosen the one that it takes', async (executor, name, levels, runs) => {
    const at = open(executor, name);
    await read(at, 'list', name);
    expect(labels()).toEqual(levels);
    expect(thinking()).toHaveTextContent(runs);
    expect(gone()).toBeUndefined();
    expect(at.sent).toEqual([]);
  });

  it.each([
    ['claude', 'haiku'], ['kimi', 'kimi-lite'], [AGY, 'gemini-2.5-flash-high'],
  ])('%s with %s: no list, for it has none or carries it in its name', async (executor, name) => {
    const at = open(executor, name);
    await read(at, 'list', name);
    expect(thinking()).toBeNull();
    expect(model()).toBeEnabled();
  });

  it.each([
    ['the agent’s default model', AGY, null, ['Low', 'High'], 'Low'],
    ['an agent with one list for all its models', 'codex', 'gpt-5.5-mini', ['Low', 'Medium', 'High', 'Extra High'], 'Medium'],
  ])('%s: as before, and no model is asked for', async (_what, executor, name, levels, runs) => {
    const at = open(executor, name);
    await read(at, 'list');
    expect(labels()).toEqual(levels);
    expect(thinking()).toHaveTextContent(runs);
  });

  it.each([['codex', 'gpt-5.5-mini'], [AGY, null]])('%s with %s: what its session offers by itself still counts', async (executor, name) => {
    const at = open(executor, name);
    const [own, level] = (offers as unknown as Record<string, Offer>)[executor]!.list.configOptions as [Raw, Raw];
    at.show({ turn_config_options: [own, { ...level, defaultValue: 'high', choices: [{ value: 'high' }, { value: 'max' }] }] as never });
    await read(at, 'list');
    expect(labels()).toEqual(['High', 'Max']);
    expect(thinking()).toHaveTextContent('High');
  });

  it('shows and saves a chosen level of the model', async () => {
    const at = open('claude', 'opus', 'xhigh');
    await read(at, 'list', 'opus');
    expect(thinking()).toHaveTextContent('Extra High');
    choose(thinking()!, 'Max');
    expect(at.sent).toEqual([['session.setEffort', 'max']]);
    expect(thinking()).toHaveTextContent('Max');
    expect(gone()).toBeUndefined();
  });

  it('until the agent has told the model’s, only what is saved shows, and nothing else can be chosen', async () => {
    let tell = (_: Response) => {};
    const at = open(AGY, 'gemini-3-flash', 'high');
    at.tells = name => (name ? new Promise(done => { tell = done; }) : null);
    await read(at, 'list', 'gemini-3-flash');
    expect(labels()).toEqual(['High']);
    at.show({ thinking_effort: null });
    expect(thinking()).toBeDisabled();
    expect(thinking()).toHaveTextContent('The agent’s default');
    await act(async () => tell(json({ ...(offers as unknown as Record<string, Offer>)[AGY]!.resolve['gemini-3-flash'], resolvedDefaults: { sessionConfig: {}, turnConfig: {} } })));
    expect(labels()).toEqual(['Medium', 'High']);
  });

  it('an agent that doesn’t answer for the model: as before', async () => {
    const at = open(AGY, 'gemini-3-flash');
    at.tells = name => (name ? json({ error: 'gone' }, 502) : null);
    await read(at, 'list', 'gemini-3-flash', 'list', 'gemini-3-flash');
    expect(labels()).toEqual(['Low', 'High']);
  });
});

describe('another model', () => {
  it('starts with its own thinking: the level before shows no more, and is not sent', async () => {
    const at = open('claude', 'opus', 'xhigh');
    await read(at, 'list', 'opus');
    choose(model(), 'Sonnet');
    await read(at, 'list', 'opus', 'sonnet');
    for (const step of [() => {}, at.confirm]) {
      step();
      expect(labels()).toEqual(['Low', 'Medium', 'High']);
      expect(thinking()).toHaveTextContent('Medium');
      expect(gone()).toBeUndefined();
    }
    expect(at.sent).toEqual([['session.setModel', 'sonnet']]);
  });

  it('that the Host refuses: the level before is there again', async () => {
    const at = open('claude', 'opus', 'xhigh');
    await read(at, 'list', 'opus');
    choose(model(), 'Sonnet');
    await read(at, 'list', 'opus', 'sonnet');
    at.show({ model: 'opus' });
    expect(thinking()).toHaveTextContent('Extra High');
  });

  it('the same level can be chosen for it at once', async () => {
    const at = open('claude', 'opus', 'high');
    await read(at, 'list', 'opus');
    choose(model(), 'Sonnet');
    await read(at, 'list', 'opus', 'sonnet');
    choose(thinking()!, 'High');
    expect(at.sent).toEqual([['session.setModel', 'sonnet'], ['session.setEffort', 'high']]);
    expect(thinking()).toHaveTextContent('High');
  });
});

describe('a saved level that the model doesn’t have', () => {
  it('stands in the list, is named, and another one ends it', async () => {
    const at = open(AGY, 'gemini-3-flash', 'low');
    await read(at, 'list', 'gemini-3-flash');
    expect(thinking()).toHaveTextContent('Low');
    expect(labels()).toEqual(['The agent’s default', 'Low', 'Medium', 'High']);
    expect(gone()).toBe('The thinking you chose before (“Low”) isn’t there for Gemini 3 Flash. Choose another one.');
    choose(thinking()!, 'High');
    expect(at.sent).toEqual([['session.setEffort', 'high']]);
    expect(labels()).toEqual(['Medium', 'High']);
    expect(gone()).toBeUndefined();
  });

  it.each([['kimi', 'kimi-lite'], ['claude', 'haiku'], [AGY, 'gemini-2.5-flash-high']])('%s with %s, which has none to choose: the agent’s default ends it', async (executor, name) => {
    const at = open(executor, name, 'high');
    await read(at, 'list', name);
    expect(labels()).toEqual(['The agent’s default', 'High']);
    expect(gone()).toMatch(/^The thinking you chose before \(“High”\) isn’t there for /);
    choose(thinking()!, 'The agent’s default');
    expect(at.sent).toEqual([['session.setEffort', null]]);
    expect(thinking()).toBeNull();
    expect(gone()).toBeUndefined();
  });
});
