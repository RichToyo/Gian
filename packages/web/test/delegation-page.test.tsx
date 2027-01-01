/**
 * Settings › Delegation (v0.8.8): how the bots pick an agent. The Host's
 * answers are recorded (fixtures/routing-host.json) and the stand-in for it is
 * compared with them first.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentsPageChrome } from '../src/agents/agents-page-context.js';
import { invalidateAgentCache, loadRoutingAvailability, resetRoutingProfile, RoutingRequestError } from '../src/api.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { availableSettingEntries } from '../src/search/registry.js';
import { matchRegistryEntries } from '../src/search/registry.js';
import { DelegationLine } from '../src/settings/delegation/DelegationLine.js';
import { noteDelegationCapability, resetDelegationCapability } from '../src/settings/delegation/capability.js';
import { changesOf, refusedField, type Draft } from '../src/settings/delegation/model.js';
import { __resetProfilesForTests } from '../src/settings/delegation/profiles.js';
import { hostGate } from '../src/settings/gate.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { SettingsNav, SettingsView } from '../src/settings/SettingsView.js';
import { MenuProvider } from '../src/ui/index.js';
import { ROUTING_ANSWERS, RoutingHost } from './fixtures/routing-host.js';
import { mockFetch } from './setup.js';

const LIST = '/api/pa/routing-profiles';
let host: RoutingHost;
let offline: boolean;
/** Answers that wait: the start of "METHOD path" → what lets them go. */
let held: Map<string, Promise<void>>;
/** The part of the page on the screen, as the browser would tell. */
let show: (visible: boolean) => void;

beforeEach(() => {
  localStorage.clear();
  __resetFeedback();
  __resetProfilesForTests();
  resetDelegationCapability();
  invalidateAgentCache();
  host = new RoutingHost();
  offline = false;
  held = new Map();
  const watching = new Set<(entries: Array<{ isIntersecting: boolean }>) => void>();
  let visible = true;
  show = next => { visible = next; act(() => { for (const tell of watching) tell([{ isIntersecting: visible }]); }); };
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly tell: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe() { watching.add(this.tell); this.tell([{ isIntersecting: visible }]); }
    disconnect() { watching.delete(this.tell); }
  });
  mockFetch(async (input, init) => {
    const url = String(input);
    if (offline) throw new TypeError('Failed to fetch');
    const answer = host.respond(url, init) ?? Response.json({ error: `Unexpected: ${url}` }, { status: 404 });
    for (const [start, until] of [...held]) {
      if (!`${init?.method ?? 'GET'} ${url}`.startsWith(start)) continue;
      await until;
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    return answer;
  });
  return () => vi.unstubAllGlobals();
});

function hold(start: string): () => Promise<void> {
  let go = () => {};
  held.set(start, new Promise(done => { go = done; }));
  return async () => { held.delete(start); await act(async () => { go(); await Promise.resolve(); }); };
}
const navigated = vi.fn();
function inApp(what: React.ReactNode) {
  return render(<LocaleProvider initial="en"><MenuProvider>{what}<Toaster /></MenuProvider></LocaleProvider>);
}
async function openPage(ready = true) {
  navigated.mockClear();
  const view = inApp(<SettingsView location={{ section: 'delegation' }} config={null} patch={() => {}} onNavigate={navigated}
                                   host={{ renderAgents: () => null, appData: { apps: [], terminalOptions: null, workspaces: [] } }} />);
  if (ready) await screen.findByTestId(`delegation-agent-${host.profiles[0]!.agentId}`);
  return { ...view, user: userEvent.setup() };
}
const row = (agent: string) => screen.getByTestId(`delegation-agent-ag-${agent}`);
const switchOf = (agent: string) => screen.getByTestId(`delegation-switch-ag-${agent}`);
const isOn = (agent: string) => switchOf(agent).getAttribute('aria-checked') === 'true';
const words = (agent: string) => [...row(agent).querySelectorAll('.ui-row-help > span')].map(line => line.textContent);
const saves = () => host.requests.filter(({ method }) => method !== 'GET');
const asked = () => host.requests.filter(({ path }) => path.startsWith('/api/pa/routes')).map(({ path }) => path.split('?')[1]);
const focus = () => act(async () => {
  document.hasFocus = () => false; window.dispatchEvent(new Event('blur'));
  document.hasFocus = () => true; window.dispatchEvent(new Event('focus'));
  await Promise.resolve();
});
const field = (name: string) => screen.getByTestId<HTMLInputElement>(`delegation-${name}`);
async function openDialog(agent: string) {
  const page = await openPage();
  await page.user.click(screen.getByTestId(`delegation-open-ag-${agent}`));
  await screen.findByTestId('delegation-dialog');
  return page;
}
const type = async (user: ReturnType<typeof userEvent.setup>, name: string, text: string) => { await user.clear(field(name)); if (text) await user.type(field(name), text); };
const save = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByTestId('delegation-save'));
const closed = () => waitFor(() => expect(screen.queryByTestId('delegation-dialog')).toBeNull());
const FULL_KEYS = ['allowedDifficulties', 'exclusionReason', 'lowWaterRatio', 'maxEffort', 'paDelegationEnabled', 'pacingMode', 'planLabel', 'poolWeight', 'specialties'];

it('the stand-in answers as the Host did', async () => {
  // In the order they were recorded; what the Host counts or measures by itself is left out.
  const plain = (body: unknown) => JSON.parse(JSON.stringify(body ?? null, (key, value: unknown) => (key === 'updatedAt' ? Boolean(value) : value))) as unknown;
  for (const key of ['defaults', 'routes-defaults', 'put-atlas', 'put-cedar', 'put-dune', 'put-grove', 'put-ember', 'all', 'routes-simple', 'routes-standard', 'routes-complex', 'routes-bad-tag',
    'bad-weight', 'bad-ratio', 'bad-label', 'bad-tags', 'bad-many-tags', 'bad-pacing', 'bad-effort', 'bad-difficulty', 'bad-field', 'gone', 'gone-delete', 'delete', 'delete-again']) {
    const said = ROUTING_ANSWERS[key]!;
    const answer = host.respond(said.path, { method: said.method, ...(said.sent !== undefined && { body: JSON.stringify(said.sent) }) })!;
    expect(answer.status, key).toBe(said.status);
    if (said.status === 204) continue;
    const body = await answer.json() as { candidates?: Array<Record<string, unknown>> };
    // Which numbers a new weight brings is the Host's: who may and who may not is compared.
    const cut = (from: unknown) => (from as typeof body).candidates?.map(({ agentId, excluded, excludedReason, profile }) => ({ agentId, excluded, excludedReason, profile })).sort((a, b) => String(a.agentId).localeCompare(String(b.agentId))) ?? from;
    expect(plain(cut(body)), key).toEqual(plain(cut(said.body)));
  }
});

describe('who sees the page', () => {
  const nav = () => inApp(<SettingsNav active="general" onSelect={() => {}} />);
  it('is below Agents while the Host has it, and nothing but its capabilities is asked for that', async () => {
    nav();
    const item = await screen.findByTestId('settings8-nav-delegation');
    expect(item).toHaveTextContent('Delegation');
    expect(item.previousElementSibling).toBe(screen.getByTestId('settings8-nav-agents'));
    expect(host.requests).toEqual([]);
  });

  it.each([[false], [undefined], ['yes']])('isn’t there when `features.routingProfiles` is %s, and a link to it opens General', async value => {
    host.features = { slackBridge: true, routingProfiles: value };
    host.state = 'older';
    nav();
    await screen.findByTestId('settings8-nav-slack-bridge');
    expect(screen.queryByTestId('settings8-nav-delegation')).toBeNull();
    await openPage(false);
    await waitFor(() => expect(navigated).toHaveBeenCalledWith({ section: 'general' }));
  });

  it.each<[string, () => Response, boolean, number]>([
    ['has it', () => Response.json({ features: { routingProfiles: true } }), true, 1],
    ['is from before the question', () => new Response('404 page not found', { status: 404 }), false, 1],
    ['has no list of features', () => Response.json({ version: '0.8.0' }), false, 1],
    ['fails, which says nothing', () => Response.json({ error: 'internal server error' }, { status: 500 }), false, 2],
  ])('a Host that %s is asked for all pages at once, and again only while nobody knows', async (_what, answer, there, times) => {
    resetSlackBridgeCapability();
    let asked = 0;
    mockFetch(async input => { if (String(input) === '/api/capabilities') asked += 1; return answer(); });
    for (let i = 0; i < 2; i += 1) {
      const { unmount } = nav();
      await act(async () => { await new Promise(done => setTimeout(done, 10)); });
      expect(screen.queryAllByTestId('settings8-nav-delegation')).toHaveLength(there ? 1 : 0);
      unmount();
    }
    expect(asked).toBe(times);
  });

  it('goes to General when the Host is another one by now', async () => {
    resetDelegationCapability('available');
    host.state = 'older';
    await openPage(false);
    await waitFor(() => expect(navigated).toHaveBeenCalledWith({ section: 'general' }));
  });

  it.each(['weight', 'quota', 'delegation', 'effort', 'plan'])('Search finds it by "%s", on a Host that has it', query => {
    const title = () => ['Delegation'];
    const found = (available: boolean) => matchRegistryEntries(availableSettingEntries({ routingProfiles: available }).filter(entry => entry.navKey === 'delegation'), query, title);
    expect(found(true).length).toBeGreaterThan(0);
    expect(found(false)).toEqual([]);
  });
});

describe('the list', () => {
  it('has every agent in the Host’s order, also those that are off, with weight, limits and plan', async () => {
    host = new RoutingHost('all');
    await openPage();
    expect(screen.getAllByTestId(/^delegation-agent-/).map(element => element.querySelector('.ui-row-label')!.textContent))
      .toEqual(['Atlas', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fjord', 'Grove', 'Haven', 'Inlet']);
    expect(words('atlas')).toEqual(['Weight 4 · Up to High · Standard, Complex · Big plan']);
    expect(words('birch')).toEqual(['Weight 1']);
    expect(words('dune')).toEqual(['Weight 1 · Up to Low · Simple']);
    expect([isOn('atlas'), isOn('cedar'), isOn('grove')]).toEqual([true, false, false]);
    // Off: why, or that it is.
    expect(words('cedar')).toEqual(['Kept for my own work']);
    expect(words('grove')).toEqual(['Bots don’t hand work to this agent.']);
    expect(screen.getByText('A change counts from the next decision. Workers that already run go on.')).toBeInTheDocument();
  });

  it('says what is left of the tightest window, and never that there is plenty where nothing is reported', async () => {
    await openPage();
    const left = (agent: string) => row(agent).querySelector('.ui-open-end')!.textContent;
    expect(['atlas', 'dune', 'ember', 'haven'].map(left)).toEqual(['Weekly · 62% left', 'Monthly · 8% left', '5h · 3% left', 'Weekly · 0% left']);
    expect(['fjord', 'grove', 'inlet'].map(left)).toEqual(['Quota not reported', 'Quota not reported', 'Quota not reported']);
  });

  const window = (more: object) => ({ id: 'weekly', label: 'Weekly', usedRatio: 0.4, resetAt: null, ...more });
  it.each<[string, string, object[]]>([
    ['read a while ago', 'Weekly · 60% left', [{ status: 'stale', windows: [window({})] }]],
    ['signed out', 'Quota not reported', [{ status: 'auth_required', windows: [window({})] }]],
    ['a window without a number', 'Quota not reported', [{ windows: [window({ usedRatio: null })] }]],
    ['one with and one without', 'Weekly · 60% left', [{ windows: [window({ label: 'Daily', usedRatio: null }), window({})] }]],
    ['paid use beyond the plan', 'Weekly · 60% left', [{ windows: [window({ id: 'extra_usage', label: 'Extra usage', usedRatio: 1 }), window({})] }]],
    ['a window that began again', 'Weekly · 60% left', [{ windows: [window({ label: '5h', usedRatio: 1, resetAt: 1 }), window({})] }]],
    ['more than all of it', 'Weekly · 0% left', [{ windows: [window({ usedRatio: 1.2 })] }]],
    ['two accounts', '5h · 20% left', [{ windows: [window({})] }, { windows: [window({ label: '5h', usedRatio: 0.8 })] }]],
    ['the account of somebody else', 'Quota not reported', [{ agentIds: ['ag-birch'], windows: [window({})] }]],
  ])('what is left with %s: %s', async (_what, left, accounts) => {
    host.quota.accounts = accounts.map((account, n) => ({ ...host.quota.accounts[0]!, id: `account-${n}`, agentIds: ['ag-atlas'], status: 'ready', ...account })) as typeof host.quota.accounts;
    await openPage();
    await waitFor(() => expect(row('atlas').querySelector('.ui-open-end')).toHaveTextContent(left));
  });

  it('says of an agent that is turned off that no bot can use it, and its switch is only a wish', async () => {
    await openPage();
    expect(words('inlet')).toEqual(['Turned off in Agents, so no bot can use it.', 'Weight 1']);
    expect(switchOf('inlet')).toHaveClass('is-idle');
    expect(switchOf('atlas')).not.toHaveClass('is-idle');
  });

  it('keeps what it had when it can’t be read again, says why, and reads again when asked', async () => {
    const { user } = await openPage();
    host.state = 'broken';
    await focus();
    expect(await screen.findByTestId('delegation-failed')).toHaveTextContent('The agents could not be read. Something went wrong in Gian (500). Try again.');
    expect(row('atlas')).toBeInTheDocument();
    host.state = null;
    host.change('ag-atlas', { poolWeight: 7 });
    await user.click(screen.getByTestId('delegation-retry'));
    await waitFor(() => expect(words('atlas')).toEqual(['Weight 7']));
    expect(screen.queryByTestId('delegation-failed')).toBeNull();
  });

  it('without a connection says so, and with no agents leads to where they are added', async () => {
    offline = true;
    const { unmount } = await openPage(false);
    expect(await screen.findByTestId('delegation-failed')).toHaveTextContent('Gian can’t be reached.');
    expect(screen.queryByTestId('delegation-routes')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Agents' })).toBeNull();
    unmount();
    offline = false;
    __resetProfilesForTests();
    host.keep();
    const { user } = await openPage(false);
    expect(await screen.findByTestId('delegation-none')).toHaveTextContent('There are no agents yet.');
    await user.click(screen.getByRole('button', { name: 'Open Agents' }));
    expect(navigated).toHaveBeenCalledWith({ section: 'agents' });
  });

  it('has the agents’ new names when the window is in front again', async () => {
    await openPage();
    host.agents = host.agents.map(agent => (agent.id === 'ag-birch' ? { ...agent, name: 'Birch at work' } : agent));
    await focus();
    await waitFor(() => expect(row('birch')).toHaveTextContent('Birch at work'));
  });

  it('is read again when the window is in front again, and an older answer doesn’t come after a newer one', async () => {
    await openPage();
    const letGo = hold(`GET ${LIST}`);
    await focus();
    held.delete(`GET ${LIST}`);
    host.change('ag-birch', { poolWeight: 9 });
    await focus();
    await waitFor(() => expect(words('birch')).toEqual(['Weight 9']));
    await letGo();
    expect(words('birch')).toEqual(['Weight 9']);
  });
});

describe('the switch of a row', () => {
  it('shows at once and saves the whole profile, over what the Host has now', async () => {
    host = new RoutingHost('all');
    const { user } = await openPage();
    // Somebody else changed it since the page was read.
    host.change('ag-atlas', { poolWeight: 9, planLabel: 'Bigger plan' });
    const letGo = hold('PUT');
    await user.click(switchOf('atlas'));
    expect(isOn('atlas')).toBe(false);
    await letGo();
    await waitFor(() => expect(words('atlas')).toEqual(['Bots don’t hand work to this agent.']));
    expect(saves()).toHaveLength(1);
    const { body } = saves()[0]!;
    expect(Object.keys(body as object).sort()).toEqual(FULL_KEYS);
    expect(body).toEqual({ planLabel: 'Bigger plan', poolWeight: 9, pacingMode: 'rolling_and_weekly', specialties: ['go', 'review'], allowedDifficulties: ['complex', 'standard'], maxEffort: 'high', paDelegationEnabled: false, exclusionReason: '', lowWaterRatio: 0.2 });
    // On again brings everything back.
    await user.click(switchOf('atlas'));
    await waitFor(() => expect(words('atlas')).toEqual(['Weight 9 · Up to High · Standard, Complex · Bigger plan']));
  });

  it('keeps the reason for the next time', async () => {
    host = new RoutingHost('all');
    const { user } = await openPage();
    await user.click(switchOf('cedar'));
    await waitFor(() => expect(words('cedar')).toEqual(['Weight 1']));
    await user.click(switchOf('cedar'));
    await waitFor(() => expect(words('cedar')).toEqual(['Kept for my own work']));
  });

  it('goes back and says so when it isn’t saved', async () => {
    const { user } = await openPage();
    host.state = 'broken';
    await user.click(switchOf('atlas'));
    await waitFor(() => expect(isOn('atlas')).toBe(true));
    expect(getSnapshot().toasts.map(({ kind, title, message }) => [kind, title, message])).toEqual([['error', 'Bots still hand work to Atlas', 'Something went wrong in Gian (500). Try again.']]);
  });

  it('saves one after the other, and only the last click counts', async () => {
    const { user } = await openPage();
    const letGo = hold('PUT');
    await user.click(switchOf('atlas'));
    await waitFor(() => expect(saves()).toHaveLength(1));
    await user.click(switchOf('atlas'));
    await user.click(switchOf('atlas'));
    await user.click(switchOf('atlas'));
    expect(isOn('atlas')).toBe(true);
    expect(saves()).toHaveLength(1);
    await letGo();
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves().map(({ body }) => (body as { paDelegationEnabled: boolean }).paDelegationEnabled)).toEqual([false, true]);
    await waitFor(() => expect(host.profile('ag-atlas').paDelegationEnabled).toBe(true));
    expect(isOn('atlas')).toBe(true);
  });

  it('two agents don’t wait for each other', async () => {
    const { user } = await openPage();
    const letGo = hold(`PUT ${LIST}/ag-atlas`);
    await user.click(switchOf('atlas'));
    await user.click(switchOf('birch'));
    await waitFor(() => expect(host.profile('ag-birch').paDelegationEnabled).toBe(false));
    await letGo();
    await waitFor(() => expect(words('atlas')).toEqual(['Bots don’t hand work to this agent.']));
  });
});

describe('a profile this version doesn’t know', () => {
  const shapes: Array<[string, object]> = [
    ['another field', { region: 'north' }], ['a field less', { lowWaterRatio: undefined }], ['another pace', { pacingMode: 'daily' }], ['another level', { maxEffort: 'max' }], ['another kind of work', { allowedDifficulties: ['heroic'] }], ['another type', { poolWeight: '4' }],
  ];
  it.each(shapes)('%s: it can only be looked at', async (_what, change) => {
    host.change('ag-atlas', change);
    await openPage();
    expect(words('atlas')).toEqual(['Can’t be changed here: it has settings that this version doesn’t know.']);
    expect(switchOf('atlas')).toBeDisabled();
    expect(screen.getByTestId('delegation-open-ag-atlas').tagName).toBe('DIV');
    expect(switchOf('birch')).toBeEnabled();
  });

  it.each(shapes)('%s that came since the page was read: nothing is saved over it', async (_what, change) => {
    const { user } = await openPage();
    host.change('ag-atlas', change);
    await user.click(switchOf('atlas'));
    await waitFor(() => expect(getSnapshot().toasts).toHaveLength(1));
    expect(getSnapshot().toasts[0]!.message).toMatch(/settings that this version doesn’t know/);
    expect(saves()).toEqual([]);
  });
});

describe('the dialog', () => {
  it('shows every field, and saves only what was changed over what the Host has', async () => {
    host = new RoutingHost('all');
    const { user } = await openDialog('atlas');
    expect(screen.getByRole('dialog', { name: 'Delegation to Atlas' })).toBeInTheDocument();
    expect([field('plan').value, field('weight').value, field('low-water').value]).toEqual(['Big plan', '4', '20']);
    expect(screen.getByRole('combobox', { name: 'Watch the quota of' })).toHaveTextContent('5 hours and the week');
    expect(screen.getByRole('combobox', { name: 'Thinking' })).toHaveTextContent('Up to High');
    expect(['Simple', 'Standard', 'Complex'].map(name => within(screen.getByRole('dialog')).getByRole<HTMLInputElement>('checkbox', { name }).checked)).toEqual([false, true, true]);
    expect(within(field('tags')).getAllByRole('listitem').map(tag => tag.textContent)).toEqual(['go', 'review']);
    host.change('ag-atlas', { planLabel: 'Changed elsewhere' });
    await type(user, 'weight', '2.5');
    await type(user, 'low-water', '7');
    await user.click(screen.getByRole('checkbox', { name: 'Simple' }));
    await save(user);
    await closed();
    expect(saves()).toHaveLength(1);
    expect(Object.keys(saves()[0]!.body as object).sort()).toEqual(FULL_KEYS);
    expect(saves()[0]!.body).toMatchObject({ planLabel: 'Changed elsewhere', poolWeight: 2.5, lowWaterRatio: 0.07, allowedDifficulties: ['simple', 'standard', 'complex'] });
    // All three are no limit.
    expect(words('atlas')).toEqual(['Weight 2.5 · Up to High · Changed elsewhere']);
  });

  it('picks from its lists, and "No limit" is none', async () => {
    host = new RoutingHost('all');
    const { user } = await openDialog('atlas');
    await user.click(screen.getByRole('combobox', { name: 'Watch the quota of' }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['What the agent reports', '5 hours and the week', 'The week only', 'The month and a short window']);
    await user.click(screen.getByRole('option', { name: 'The week only' }));
    await user.click(screen.getByRole('combobox', { name: 'Thinking' }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['No limit', 'Up to Low', 'Up to Medium', 'Up to High', 'Up to Extra High']);
    await user.click(screen.getByRole('option', { name: 'No limit' }));
    await save(user);
    await closed();
    expect(saves()[0]!.body).toMatchObject({ pacingMode: 'weekly_only', maxEffort: '' });
  });

  it('asks why only while it is off, and keeps the switch for its button', async () => {
    const { user } = await openDialog('birch');
    expect(screen.queryByTestId('delegation-reason')).toBeNull();
    await user.click(screen.getByRole('switch', { name: 'Bots may hand work to this agent' }));
    await user.type(field('reason'), '  Only for reviews ');
    expect(saves()).toEqual([]);
    await save(user);
    await closed();
    expect(saves()[0]!.body).toMatchObject({ paDelegationEnabled: false, exclusionReason: 'Only for reviews' });
    expect(words('birch')).toEqual(['Only for reviews']);
  });

  it.each([['weight', '0'], ['weight', '-1'], ['weight', '101'], ['weight', 'four'], ['weight', ''], ['weight', '1e1'], ['low-water', '101'], ['low-water', '-1'], ['low-water', ''], ['plan', 'x'.repeat(513)], ['plan', '\u00e9'.repeat(257)], ['plan', 'one\ttwo']])(
    'refuses %s "%s" at its field, asks the Host nothing and keeps what was typed', async (name, text) => {
      const { user } = await openDialog('atlas');
      await user.clear(field(name));
      if (text) { await user.click(field(name)); await user.paste(text); }
      await save(user);
      const error = await screen.findByTestId(`delegation-${name}-error`);
      expect(field(name)).toHaveAccessibleDescription(expect.stringContaining(error.textContent!));
      expect(field(name)).toBeInvalid();
      expect(field(name).value).toBe(text);
      // It may be out of sight.
      expect(field(name)).toHaveFocus();
      expect(saves()).toEqual([]);
      await user.type(field(name), '1');
      expect(screen.queryByTestId(`delegation-${name}-error`)).toBeNull();
    });

  it('leads to the first of two refused fields, and then leaves the focus where it is', async () => {
    const { user } = await openDialog('atlas');
    await type(user, 'low-water', '101');
    await type(user, 'weight', '0');
    await save(user);
    expect(field('weight')).toHaveFocus();
    await user.keyboard('.5');
    expect(field('weight')).toHaveFocus();
    expect(field('weight').value).toBe('0.5');
    expect(field('low-water')).toBeInvalid();
  });

  it.each([['weight', '0.01', { poolWeight: 0.01 }], ['weight', '100', { poolWeight: 100 }], ['weight', '1,5', { poolWeight: 1.5 }], ['low-water', '0', { lowWaterRatio: 0 }], ['low-water', '100', { lowWaterRatio: 1 }], ['low-water', '12.5', { lowWaterRatio: 0.125 }], ['plan', 'x'.repeat(512), { planLabel: 'x'.repeat(512) }]])(
    'takes %s "%s"', async (name, text, sent) => {
      const { user } = await openDialog('atlas');
      await user.clear(field(name));
      await user.click(field(name));
      await user.paste(text);
      await save(user);
      await closed();
      expect(saves()[0]!.body).toMatchObject(sent);
    });

  it.each([
    ['bad-weight', 'weight', 'weight-error', 'Type a number above 0 and up to 100.'], ['bad-ratio', 'low-water', 'low-water-error', 'Type a number from 0 to 100.'],
    ['bad-label', 'plan', 'plan-error', 'This is too long, or has a character in it that can’t be saved.'], ['bad-tags', 'weight', 'tags-error', 'A tag has up to 64 letters a to z, digits, - and _, and starts with a letter or a digit.'],
    ['bad-many-tags', 'weight', 'tags-error', '32 tags fit. Remove one first.'],
  ])('what the Host refuses (%s) stands at its field, and what was typed stays', async (answer, typed, at, sentence) => {
    const { user } = await openDialog('atlas');
    await type(user, typed, '3');
    const said = ROUTING_ANSWERS[answer]!;
    host.respond = (respond => (url: string, init?: RequestInit) => (init?.method === 'PUT' ? Response.json(said.body, { status: said.status }) : respond(url, init)))(host.respond.bind(host));
    await save(user);
    expect(await screen.findByTestId(`delegation-${at}`)).toHaveTextContent(sentence);
    await waitFor(() => expect(document.activeElement).toBeInvalid());
    expect(field(typed).value).toBe('3');
    expect(screen.queryByTestId('delegation-dialog-error')).toBeNull();
  });

  it.each([['the Host fails', () => { host.state = 'broken'; }, 'Something went wrong in Gian (500). Try again.'], ['there is no connection', () => { offline = true; }, 'Gian can’t be reached.']])(
    'stays open with what was typed when %s, and saves the next time', async (_when, fail, sentence) => {
      const { user } = await openDialog('atlas');
      await type(user, 'plan', 'Small plan');
      fail();
      await save(user);
      expect(await screen.findByTestId('delegation-dialog-error')).toHaveTextContent(sentence);
      expect(field('plan').value).toBe('Small plan');
      host.state = null;
      offline = false;
      await save(user);
      await closed();
      expect(host.profile('ag-atlas').planLabel).toBe('Small plan');
    });

  it('says when the agent was deleted meanwhile, keeps what was typed and its name, and saves nothing', async () => {
    const { user } = await openDialog('atlas');
    await type(user, 'plan', 'Small plan');
    host.keep('ag-birch');
    await save(user);
    expect(await screen.findByTestId('delegation-dialog-error')).toHaveTextContent('Atlas was deleted meanwhile, so nothing can be saved for it.');
    expect(field('plan').value).toBe('Small plan');
    await waitFor(() => expect(screen.getByTestId('delegation-save')).toBeDisabled());
    expect(screen.queryByTestId('delegation-agent-ag-atlas')).toBeNull();
    expect(saves()).toEqual([]);
  });

  it('says so too as soon as the list is read without it, by the name it had, and Enter does nothing', async () => {
    host = new RoutingHost('all');
    const { user } = await openDialog('atlas');
    await type(user, 'plan', 'Small plan');
    host.keep('ag-birch');
    await focus();
    expect(await screen.findByTestId('delegation-dialog-error')).toHaveTextContent('Atlas was deleted meanwhile');
    // By then the agents were read without it too.
    await act(async () => { await new Promise(done => setTimeout(done, 20)); });
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Delegation to Atlas');
    expect([field('save'), field('reset')].map(button => button.disabled)).toEqual([true, true]);
    const before = host.requests.length;
    fireEvent.submit(screen.getByTestId('delegation-dialog'));
    await user.type(field('plan'), '{Enter}');
    expect(host.requests).toHaveLength(before);
  });

  it('keeps what was typed when the list is read again, and every other field follows', async () => {
    const { user } = await openDialog('atlas');
    await type(user, 'plan', 'My words');
    host.change('ag-atlas', { planLabel: 'Theirs', poolWeight: 6 });
    await focus();
    await waitFor(() => expect(field('weight').value).toBe('6'));
    expect(field('plan').value).toBe('My words');
  });

  it('asks before something typed is lost, and not when nothing differs', async () => {
    const { user } = await openDialog('atlas');
    await type(user, 'weight', '3');
    await type(user, 'weight', '1');
    await user.keyboard('{Escape}');
    await closed();
    await user.click(screen.getByTestId('delegation-open-ag-atlas'));
    await type(user, 'weight', '3');
    await user.keyboard('{Escape}');
    expect(await screen.findByTestId('dialog-discard')).toBeInTheDocument();
    await user.click(screen.getByTestId('dialog-keep'));
    expect(field('weight').value).toBe('3');
    expect(saves()).toEqual([]);
  });

  it('Enter saves, and with nothing changed it only closes', async () => {
    const { user } = await openDialog('atlas');
    await user.type(field('weight'), '{Enter}');
    await closed();
    expect(saves()).toEqual([]);
    await user.click(screen.getByTestId('delegation-open-ag-atlas'));
    await type(user, 'weight', '3{Enter}');
    await closed();
    expect(host.profile('ag-atlas').poolWeight).toBe(3);
  });

  it('is locked while it saves, and saves once', async () => {
    const { user } = await openDialog('atlas');
    await type(user, 'weight', '3');
    const letGo = hold('PUT');
    await save(user);
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeInTheDocument();
    expect(field('weight')).toBeDisabled();
    await user.keyboard('{Escape}{Enter}');
    expect(screen.getByTestId('delegation-dialog')).toBeInTheDocument();
    await letGo();
    await closed();
    expect(saves()).toHaveLength(1);
  });

  it('goes back to the defaults after a question, and says that it did', async () => {
    host = new RoutingHost('all');
    const { user } = await openDialog('cedar');
    await user.click(screen.getByTestId('delegation-reset'));
    const question = await screen.findByRole('alertdialog', { name: 'Reset delegation to Cedar?' });
    expect(question).toHaveTextContent('Bots may hand work to it again.');
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(saves()).toEqual([]);
    await user.click(screen.getByTestId('delegation-reset'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reset' }));
    await closed();
    expect(saves().map(({ method, path }) => `${method} ${path}`)).toEqual([`DELETE ${LIST}/ag-cedar`]);
    expect(words('cedar')).toEqual(['Weight 1']);
    expect(isOn('cedar')).toBe(true);
    expect(getSnapshot().toasts.map(({ message }) => message)).toEqual(['Delegation to Cedar is back on the defaults.']);
  });

  it('has nothing to reset where nothing is saved', async () => {
    await openDialog('birch');
    expect(screen.getByTestId('delegation-reset')).toBeDisabled();
  });
});

describe('the tags', () => {
  const tags = () => within(field('tags')).queryAllByRole('listitem').map(tag => tag.textContent);
  it('are made by a space, a comma, Enter and leaving the field, in small letters and once', async () => {
    const { user } = await openDialog('birch');
    await user.type(field('tags-line'), 'Go review,GO UI-Design{Enter}');
    expect(tags()).toEqual(['go', 'review', 'ui-design']);
    expect(screen.getByTestId('delegation-dialog')).toBeInTheDocument();
    await user.type(field('tags-line'), 'sql');
    await user.click(field('weight'));
    expect(tags()).toEqual(['go', 'review', 'ui-design', 'sql']);
    await user.click(screen.getByRole('button', { name: 'Remove review' }));
    expect(field('tags-line')).toHaveFocus();
    await user.keyboard('{Backspace}');
    expect(tags()).toEqual(['go', 'ui-design']);
    expect(field('tags-line').value).toBe('sql');
    await user.clear(field('tags-line'));
    await user.paste('docs, tests');
    await user.click(field('weight'));
    await save(user);
    await closed();
    expect(saves()[0]!.body).toMatchObject({ specialties: ['go', 'ui-design', 'docs', 'tests'] });
  });

  it('a word that is still in the line is saved too', async () => {
    const { user } = await openDialog('birch');
    await user.type(field('tags-line'), 'Go');
    await user.click(screen.getByTestId('delegation-save'));
    await closed();
    expect(saves()[0]!.body).toMatchObject({ specialties: ['go'] });
  });

  it('what is none stays in the line and says why, and nothing is saved', async () => {
    const { user } = await openDialog('birch');
    await user.type(field('tags-line'), 'c++ ');
    expect(tags()).toEqual([]);
    expect(field('tags-line').value).toBe('c++');
    expect(screen.getByTestId('delegation-tags-error')).toHaveTextContent('A tag has up to 64 letters');
    expect(field('tags-line')).toBeInvalid();
    await save(user);
    expect(saves()).toEqual([]);
    expect(screen.getByTestId('delegation-dialog')).toBeInTheDocument();
  });

  it('Backspace takes one back only from an empty line and not while it is held, and an input method has its Enter for itself', async () => {
    host.change('ag-birch', { specialties: ['go', 'sql'] });
    const { user } = await openDialog('birch');
    await user.type(field('tags-line'), 'ab');
    fireEvent.keyDown(field('tags-line'), { key: 'Backspace' });
    expect(tags()).toEqual(['go', 'sql']);
    fireEvent.keyDown(field('tags-line'), { key: 'Enter', isComposing: true, keyCode: 229 });
    expect([tags(), field('tags-line').value]).toEqual([['go', 'sql'], 'ab']);
    // Its word is whole when the field is left in the middle of it.
    fireEvent.compositionStart(field('tags-line'));
    fireEvent.change(field('tags-line'), { target: { value: 'abc' } });
    fireEvent.blur(field('tags-line'));
    expect(tags()).toEqual(['go', 'sql', 'abc']);
    await user.click(screen.getByRole('button', { name: 'Remove abc' }));
    fireEvent.keyDown(field('tags-line'), { key: 'Backspace', repeat: true });
    expect(tags()).toEqual(['go', 'sql']);
  });

  it('are 32 at most', async () => {
    const { user } = await openDialog('birch');
    await user.click(field('tags-line'));
    await user.paste(Array.from({ length: 33 }, (_, n) => `t${n}`).join(' '));
    expect(tags()).toHaveLength(32);
    expect(field('tags-line').value).toBe('t32');
    expect(screen.getByTestId('delegation-tags-error')).toHaveTextContent('32 tags fit. Remove one first.');
  });
});

describe('who would get the work', () => {
  const list = () => screen.getAllByTestId(/^delegation-route-ag-/).map(element => [element.querySelector('.ui-row-label')!.textContent, element.dataset.state, element.querySelector('.ui-row-help')!.textContent, element.querySelector('.ui-open-end')?.textContent ?? '']);
  const settled = () => waitFor(() => expect(screen.getByRole('list', { name: 'Who would get the work' })).not.toHaveAttribute('aria-busy'));

  it('has the Host’s order, marks its first choice, and says what is left out and why', async () => {
    host = new RoutingHost('all');
    await openPage();
    await settled();
    expect(list()).toEqual([
      ['Atlas', 'recommended', 'Medium thinking · 62% left', 'Gets the work'],
      ['Birch', 'candidate', 'Medium thinking · 88% left', ''],
      ['Ember', 'candidate', expect.stringMatching(/^Medium thinking · 3% left/), ''],
      ['Fjord', 'candidate', 'Medium thinking · Quota not reported', ''],
      ['Cedar', 'excluded', 'Off: Kept for my own work', 'Left out'],
      ['Grove', 'excluded', 'Bots don’t hand work to this agent.', 'Left out'],
      ['Dune', 'excluded', 'Not for standard work.', 'Left out'],
    ]);
    // The Host doesn't name those it didn't look at.
    expect(screen.getByTestId('delegation-routes-missing')).toHaveTextContent('Not in the list, because off, not ready or out of quota: Haven, Inlet.');
    expect(screen.getByTestId('delegation-routes').textContent).not.toMatch(/score|\d\d\d/i);
  });

  it('shows the Host’s reasons when asked, without its notes for itself', async () => {
    host = new RoutingHost('all');
    const { user } = await openPage();
    await settled();
    expect(screen.queryByText(/Pool weight/)).toBeNull();
    const open = screen.getByTestId('delegation-route-open-ag-atlas');
    expect(open).toHaveAttribute('aria-expanded', 'false');
    await user.click(open);
    const why = within(screen.getByRole('list', { name: 'Why Atlas stands here' })).getAllByRole('listitem').map(item => item.textContent);
    expect(why).toContain('Pool weight 4.00 scales reported remaining capacity');
    expect(why.join(' ')).not.toMatch(/enabled_agent|difficulty:/);
    // Why it is left out stands there already.
    await user.click(screen.getByTestId('delegation-route-open-ag-cedar'));
    expect(within(screen.getByRole('list', { name: 'Why Cedar stands here' })).queryByText(/disabled/)).toBeNull();
  });

  it('asks once for standard work, then for what is chosen, with the tags', async () => {
    const { user } = await openPage();
    await settled();
    expect(asked()).toEqual(['difficulty=standard']);
    await user.click(screen.getByRole('radio', { name: 'Complex' }));
    await settled();
    await user.type(screen.getByTestId('delegation-ask-tags-line'), 'Go');
    expect(asked()).toEqual(['difficulty=standard', 'difficulty=complex']);
    await user.keyboard(' ');
    await settled();
    await user.type(screen.getByTestId('delegation-ask-tags-line'), 'c++{Enter}');
    expect(screen.getByText(/A tag has up to 64 letters/)).toBeInTheDocument();
    await settled();
    expect(asked()).toEqual(['difficulty=standard', 'difficulty=complex', 'difficulty=complex&tags=go']);
  });

  it('says that it is asking, and that an agent is spared because little is left', async () => {
    const letGo = hold('GET /api/pa/routes');
    host.respond = (respond => (url: string, init?: RequestInit) => {
      const answer = respond(url, init);
      if (!url.startsWith('/api/pa/routes')) return answer;
      return { ok: true, status: 200, json: async () => { const body = await answer!.json() as { candidates: Array<{ agentId: string; warnings: string[] }> }; for (const one of body.candidates) one.warnings = one.agentId === 'ag-ember' ? ['low_quota_guardrail'] : []; return body; } } as unknown as Response;
    })(host.respond.bind(host));
    await openPage();
    expect(screen.getByText('Asking…')).toBeInTheDocument();
    await letGo();
    await settled();
    expect(screen.queryByText('Asking…')).toBeNull();
    expect(list().filter(([, , words]) => /spared/i.test(words!)).map(([name]) => name)).toEqual(['Ember']);
  });

  it('asks nothing before it is on the screen, and nothing again when it only comes back', async () => {
    show(false);
    const { user } = await openPage();
    await act(async () => { await Promise.resolve(); });
    expect(asked()).toEqual([]);
    show(true);
    await settled();
    show(false);
    show(true);
    expect(asked()).toHaveLength(1);
    // What changed while it was out of sight is asked when it is there again.
    show(false);
    await user.click(switchOf('atlas'));
    await waitFor(() => expect(host.profile('ag-atlas').paDelegationEnabled).toBe(false));
    expect(asked()).toHaveLength(1);
    show(true);
    await waitFor(() => expect(asked()).toHaveLength(2));
  });

  it('asks again after a save and when the window is in front again, and not by the clock', async () => {
    const { user } = await openPage();
    await settled();
    await user.click(switchOf('atlas'));
    await waitFor(() => expect(list()[0]).toEqual(['Birch', 'recommended', expect.anything(), 'Gets the work']));
    expect(list().at(-1)).toEqual(['Atlas', 'excluded', 'Bots don’t hand work to this agent.', 'Left out']);
    expect(asked()).toHaveLength(2);
    await focus();
    await waitFor(() => expect(asked()).toHaveLength(3));
    vi.useFakeTimers();
    try { await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); }); } finally { vi.useRealTimers(); }
    expect(asked()).toHaveLength(3);
  });

  it('a late answer never takes the place of a newer one, and what was there stays until then', async () => {
    host = new RoutingHost('all');
    const { user } = await openPage();
    await settled();
    const letGo = hold('GET /api/pa/routes?difficulty=simple');
    await user.click(screen.getByRole('radio', { name: 'Simple' }));
    expect(screen.getByRole('list', { name: 'Who would get the work' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('delegation-route-ag-dune').dataset.state).toBe('excluded');
    await user.click(screen.getByRole('radio', { name: 'Complex' }));
    await settled();
    await letGo();
    expect(screen.getByTestId('delegation-route-ag-dune')).toHaveTextContent('Not for complex work.');
    // And nothing was asked once more because of it.
    await settled();
    expect(asked()).toHaveLength(3);
    expect(screen.queryByTestId('delegation-routes-failed')).toBeNull();
  });

  it('nobody can take it: that is an answer and no fault', async () => {
    host.state = 'nobody';
    host.respond = (respond => (url: string, init?: RequestInit) => respond(url, init))(host.respond.bind(host));
    await openPage();
    const note = await screen.findByTestId('delegation-routes-nobody');
    expect(note).toHaveTextContent('No agent can take this work now');
    expect(note).toHaveTextContent('No ready worker matches capabilities, locks and non-exhausted quota');
    expect(screen.queryByTestId('delegation-routes-failed')).toBeNull();
  });

  it('with every agent off nobody looks chosen', async () => {
    for (const { agentId } of host.profiles) host.change(agentId, { paDelegationEnabled: false });
    await openPage();
    expect(await screen.findByTestId('delegation-routes-nobody')).toHaveTextContent('No agent can take this work now');
    expect(new Set(list().map(([, state]) => state))).toEqual(new Set(['excluded']));
    expect(screen.queryByTestId('delegation-route-first')).toBeNull();
  });

  it('never marks an agent that is left out, whatever else the answer says', async () => {
    host.change('ag-atlas', { paDelegationEnabled: false });
    host.respond = (respond => (url: string, init?: RequestInit) => {
      const answer = respond(url, init);
      if (!url.startsWith('/api/pa/routes')) return answer;
      return { ok: true, status: 200, json: async () => { const body = await answer!.json() as { candidates: Array<{ recommended: boolean }> }; for (const one of body.candidates) one.recommended = true; return body; } } as unknown as Response;
    })(host.respond.bind(host));
    await openPage();
    await settled();
    expect(screen.getByTestId('delegation-route-ag-atlas').dataset.state).toBe('excluded');
    expect(within(screen.getByTestId('delegation-route-ag-atlas')).queryByText('Gets the work')).toBeNull();
  });

  it('says why it couldn’t be asked, and asks again', async () => {
    const { user } = await openPage();
    await settled();
    host.state = 'broken';
    await user.click(screen.getByRole('radio', { name: 'Simple' }));
    const failed = await screen.findByTestId('delegation-routes-failed');
    expect(failed).toHaveTextContent('This could not be asked. Something went wrong in Gian (500). Try again.');
    host.state = null;
    await user.click(within(failed).getByRole('button', { name: 'Retry' }));
    await settled();
    expect(screen.queryByTestId('delegation-routes-failed')).toBeNull();
  });
});

describe('the line on an agent’s own page', () => {
  const line = (agentId: string) => inApp(<DelegationLine agentId={agentId} onOpen={navigated} />);
  it('says it in one line, with a way to the page', async () => {
    host = new RoutingHost('all');
    navigated.mockClear();
    line('ag-atlas');
    expect(await screen.findByTestId('agent-delegation')).toHaveTextContent('DelegationOn, weight 4, up to High, only standard and complex work');
    await userEvent.setup().click(screen.getByTestId('agent-delegation-open'));
    expect(navigated).toHaveBeenCalledTimes(1);
  });

  it.each([['ag-birch', 'On, weight 1'], ['ag-cedar', 'Off: Kept for my own work'], ['ag-grove', 'Off. Bots don’t hand work to this agent.']])('%s: %s', async (agentId, sentence) => {
    host = new RoutingHost('all');
    line(agentId);
    expect(await screen.findByTestId('agent-delegation')).toHaveTextContent(`Delegation${sentence}`);
  });

  it('goes when the Host is another one by now', async () => {
    line('ag-atlas');
    await screen.findByTestId('agent-delegation');
    act(() => noteDelegationCapability(false));
    expect(screen.queryByTestId('agent-delegation')).toBeNull();
  });

  it('isn’t there on a Host without it, and nothing is asked', async () => {
    host.features = {};
    line('ag-atlas');
    await act(async () => { await new Promise(done => setTimeout(done, 20)); });
    expect(screen.queryByTestId('agent-delegation')).toBeNull();
    expect(host.requests).toEqual([]);
  });
});

describe('what no click shows', () => {
  const t = (key: string) => key;
  it('a word that is still in the line of tags is meant too, also when the field was never left', () => {
    expect(changesOf({ tags: ['go'], typed: 'SQL docs' }, t)).toEqual({ changes: { specialties: ['go', 'sql', 'docs'] }, errors: {} });
  });
  it('the Host has one sentence for two texts: it goes to the longer one', () => {
    const no = new RoutingRequestError(400, (ROUTING_ANSWERS['bad-label']!.body as { error: string }).error);
    expect(refusedField(no, { reason: 'long', plan: '' } as Draft, t)).toEqual({ reason: 'delegation.error.text' });
    expect(refusedField(no, { reason: '', plan: 'long' } as Draft, t)).toEqual({ plan: 'delegation.error.text' });
  });
  it('an agent’s id is one part of the path', async () => {
    let asked = '';
    mockFetch(async input => { asked = String(input); return new Response(null, { status: 204 }); });
    await resetRoutingProfile('ag/one two');
    expect(asked).toBe(`${LIST}/ag%2Fone%20two`);
  });
  it('a Host that fails has said neither yes nor no', async () => {
    mockFetch(async () => Response.json({ error: 'internal server error' }, { status: 500 }));
    await expect(loadRoutingAvailability()).rejects.toMatchObject({ status: 500 });
  });
  it('whether the Host has it is asked once, also by two at a time', async () => {
    let reads = 0;
    const gate = hostGate(async () => { reads += 1; return true; });
    await Promise.all([gate.refresh(), gate.refresh()]);
    expect([reads, gate.get()]).toEqual([1, 'available']);
  });
  it('an agent’s page in Settings leads here', async () => {
    function Line() { return <button onClick={useAgentsPageChrome()?.openDelegation}>to it</button>; }
    inApp(<SettingsView location={{ section: 'agents' }} config={null} patch={() => {}} onNavigate={navigated} host={{ renderAgents: () => <Line /> }} />);
    navigated.mockClear();
    await userEvent.setup().click(screen.getByRole('button', { name: 'to it' }));
    expect(navigated).toHaveBeenCalledWith({ section: 'delegation' });
  });
});
