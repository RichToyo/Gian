/**
 * Settings › Bot activity (v0.8.8, `paLifecycleV2`): how Gian's own tools work
 * for the bots. The numbers are what a real Host answered
 * (fixtures/bot-work-host.json); an older Host has no such page.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { share, timeWords, ToolActivity, type ToolStats } from '../src/botsv8/ToolActivity.js';
import { CommandPalette } from '../src/components/CommandPalette.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { availableSettingEntries, matchRegistryEntries } from '../src/search/registry.js';
import { SettingsNav, SettingsView } from '../src/settings/SettingsView.js';
import { resolveSettingsLink } from '../src/settings/aliases.js';
import { resetBotActivityCapability } from '../src/settings/bot-activity/capability.js';
import { resetDelegationCapability } from '../src/settings/delegation/capability.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { MenuProvider } from '../src/ui/index.js';
import { ANSWERS, around, WorkHost, workFetch } from './fixtures/bot-work-host.js';
import { mockFetch } from './setup.js';

const NOW = Date.parse('2026-12-31T10:00:00.000Z');
let features: Record<string, unknown> = {};
let capabilities = 0;
const stats = (over: Partial<ToolStats> = {}): ToolStats => ({
  total_calls: 1, success_count: 1, first_call_count: 1, first_call_success_count: 1, schema_failure_count: 0, permission_denied_count: 0, execution_error_count: 0, p50_latency_ms: 4, p95_latency_ms: 9, ...over,
});
const t = (key: string) => EN[key]!;
const englishTitles = (entry: { titleKey: string }) => [EN[entry.titleKey]!];

function hostWith(telemetry: object | null) {
  const host = new WorkHost('b1', () => NOW);
  host.telemetry = telemetry as Record<string, unknown> | null;
  capabilities = 0;
  mockFetch(workFetch(host, url => {
    if (url !== '/api/capabilities') return null;
    capabilities += 1;
    return Response.json({ version: '0.8.8', features });
  }));
  return host;
}
const recorded = () => around(ANSWERS.telemetry!.body, NOW);
const page = (section: 'bot-activity' | 'general' = 'bot-activity', onNavigate = vi.fn()) => (
  <LocaleProvider locale="en"><MenuProvider>
    <SettingsNav active={section} onSelect={() => {}} />
    <SettingsView location={{ section }} config={null} patch={() => {}} onNavigate={onNavigate} host={{ renderAgents: () => null }} />
  </MenuProvider></LocaleProvider>
);
const row = (within_: HTMLElement, label: string) => within(within_).getByText(label, { selector: '.ui-row-label' }).closest('.ui-row')!.textContent;
const asked = (host: WorkHost) => host.requests.map(request => request.path);

beforeEach(() => {
  vi.restoreAllMocks();
  resetBotActivityCapability(); resetDelegationCapability(); resetSlackBridgeCapability();
  features = { slackBridge: true, routingProfiles: true, paLifecycleV2: true };
});

describe('where it is', () => {
  const inNav = () => within(screen.getByRole('navigation')).queryByRole('button', { name: 'Bot activity' });
  const settle = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 10); }); });

  it('stands in Settings among the agents and has a link', async () => {
    hostWith(recorded());
    render(page());
    const nav = screen.getByRole('navigation');
    expect(await within(nav).findByRole('button', { name: 'Bot activity' })).toBeInTheDocument();
    expect(within(nav).getAllByRole('button').map(button => button.textContent).join('|')).toContain('Agents|Delegation|Automations|Connectors|Bot activity|');
    expect(await screen.findByTestId('tool-activity-all')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Bot activity' })).toBeInTheDocument();
    expect(resolveSettingsLink('botActivity')).toMatchObject({ section: 'bot-activity' });
  });

  it.each(['bot activity', 'tool calls', 'telemetry', 'how long tools take'])('Search finds it by "%s", on a Host that has it', words => {
    const found = (paLifecycleV2: boolean) => matchRegistryEntries(availableSettingEntries({ paLifecycleV2 }), words, englishTitles).map(({ entry }) => entry.id);
    expect(found(true)).toEqual(['botActivity']);
    expect(found(false)).toEqual([]);
  });

  it.each([[true], [false]])('is in the search window when `features.paLifecycleV2` is %s, for one request', async paLifecycleV2 => {
    features = { ...features, paLifecycleV2 };
    hostWith(null);
    const onOpenSetting = vi.fn();
    render(<LocaleProvider locale="en"><CommandPalette open onClose={vi.fn()} sessions={[]} workspaces={[]} onNavigate={vi.fn()} onOpenSetting={onOpenSetting} onCommand={vi.fn()}
                                                       context={{ hasActiveSession: false, workbenchActive: false, canGoBack: false, canGoForward: false, inspectorAvailable: false, browserAvailable: false }} /></LocaleProvider>);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText(/Search sessions, messages/), 'bot activity');
    if (paLifecycleV2) await user.click(await screen.findByRole('option', { name: /Bot activity/ }));
    else expect(await screen.findByText(/No results for/)).toBeInTheDocument();
    expect(onOpenSetting.mock.calls.map(([page]) => page as string)).toEqual(paLifecycleV2 ? ['botActivity'] : []);
    expect(capabilities).toBe(1);
  });

  // Slack Bridge, Delegation and Bot activity: one question for the list and the page that is open.
  it('three pages that need a feature cost one request, and none when the list opens again', async () => {
    hostWith(recorded());
    const { unmount } = render(page());
    await screen.findByTestId('tool-activity-all');
    for (const key of ['slack-bridge', 'delegation', 'bot-activity']) expect(screen.getByTestId(`settings8-nav-${key}`)).toBeInTheDocument();
    expect(capabilities).toBe(1);
    unmount();
    render(page());
    expect(inNav()).toBeInTheDocument();
    await settle();
    expect(capabilities).toBe(1);
  });

  it.each([['an older Host', undefined], ['a Host that has it off', false], ['a Host with another word', 'yes']])('is nowhere on %s, and a link opens General', async (_which, paLifecycleV2) => {
    features = { slackBridge: true, routingProfiles: true, paLifecycleV2 };
    const host = hostWith(null);
    const onNavigate = vi.fn();
    const { unmount } = render(page('general', onNavigate));
    await screen.findByTestId('settings8-nav-delegation');
    expect(inNav()).toBeNull();
    unmount();
    // What is known by now: its numbers aren't asked for.
    render(page('bot-activity', onNavigate));
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({ section: 'general' }));
    expect(inNav()).toBeNull();
    expect(host.requests).toEqual([]);
  });

  it('goes to General when the Host is another one by now', async () => {
    resetBotActivityCapability('available');
    const host = hostWith(null);
    host.fail.set('GET /api/pa/telemetry?days=7', { status: 404, body: {} });
    const onNavigate = vi.fn();
    render(page('bot-activity', onNavigate));
    expect(inNav()).toBeInTheDocument();
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({ section: 'general' }));
    expect(inNav()).toBeNull();
  });

  it('stays while the Host only fails', async () => {
    resetBotActivityCapability('available');
    const host = hostWith(null);
    host.fail.set('GET /api/pa/telemetry?days=7', { status: 500, body: {} });
    const onNavigate = vi.fn();
    render(page('bot-activity', onNavigate));
    await screen.findByTestId('tool-activity-unread');
    expect(onNavigate).not.toHaveBeenCalled();
    expect(inNav()).toBeInTheDocument();
  });
});

describe('what it says', () => {
  const open = () => render(<LocaleProvider locale="en"><ToolActivity /></LocaleProvider>);

  it('has the Host’s numbers in words, and the tools by how often they are used', async () => {
    hostWith(recorded());
    open();
    const all = await screen.findByTestId('tool-activity-all');
    expect(row(all, 'Calls')).toBe('CallsHow often your bots used Gian’s tools. 5 of these calls worked.9');
    expect(row(all, 'Worked at the first try')).toBe('Worked at the first tryThe first time a bot used a tool in an answer: 3 of 6 worked.50%');
    expect(row(all, 'Called wrongly')).toMatch(/2$/);
    expect(row(all, 'Not allowed')).toMatch(/1$/);
    expect(row(all, 'Failed')).toMatch(/1$/);
    expect(row(all, 'Usual time')).toBe('Usual time19 of 20 calls took 2.3 s or less.9 ms');
    const tools = within(screen.getByTestId('tool-activity-tools')).getAllByRole('listitem');
    expect(tools[0]).toHaveTextContent('Send a message100% at the first try · usually 9 ms · 1 called wrongly4 calls');
    expect(tools.find(tool => tool.dataset.tool === 'browser.open')).toHaveTextContent('browser.open0% at the first try · usually 1 ms · 1 not allowed1 call');
    expect(tools).toHaveLength(Object.keys(ANSWERS.telemetry!.body.per_tool as object).length);
  });

  it('never rounds a failure away, and says times as people do', () => {
    expect([share(999, 1000), share(1000, 1000), share(1, 1000), share(0, 3), share(2, 3)]).toEqual(['99%', '100%', '1%', '0%', '67%']);
    expect([0, 1, 999, 1000, 9960, 61_400].map(ms => timeWords(ms, t))).toEqual(['under 1 ms', '1 ms', '999 ms', '1.0 s', '10.0 s', '61 s']);
  });

  it('says that nothing was called, not that nothing worked', async () => {
    hostWith(null);
    open();
    expect(await screen.findByTestId('tool-activity-none')).toHaveTextContent('No calls in this time');
    expect(screen.queryByTestId('tool-activity-all')).toBeNull();
    expect(screen.getByTestId('tool-activity')).not.toHaveTextContent('%');
  });

  it('leaves out the first try where there was none', async () => {
    const one = stats({ total_calls: 2, success_count: 2, first_call_count: 0, first_call_success_count: 0 });
    hostWith({ ...one, per_tool: { im_send: one } });
    open();
    expect(await screen.findByTestId('tool-activity-all')).not.toHaveTextContent('first try');
    expect(screen.getByTestId('tool-activity-tools')).toHaveTextContent('Send a messageusually 4 ms2 calls');
  });

  it('asks for the time that was chosen, and shows no numbers of another one under it', async () => {
    const user = userEvent.setup();
    const host = hostWith(recorded());
    open();
    await screen.findByTestId('tool-activity-all');
    let go = () => {};
    host.hold = new Promise(resolve => { go = resolve; });
    await user.click(screen.getByRole('radio', { name: '30 days' }));
    expect(screen.queryByTestId('tool-activity-all')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    // Two at once: only the last one that was chosen counts.
    await user.click(screen.getByRole('radio', { name: '24 hours' }));
    host.hold = null;
    await act(async () => { go(); await Promise.resolve(); });
    await screen.findByTestId('tool-activity-all');
    expect(asked(host)).toEqual(['/api/pa/telemetry?days=7', '/api/pa/telemetry?days=30', '/api/pa/telemetry?days=1']);
    expect(screen.getByRole('radio', { name: '24 hours' })).toBeChecked();
  });

  it('keeps the numbers of the time that was chosen last, when an earlier answer comes later', async () => {
    const user = userEvent.setup();
    const host = hostWith(recorded());
    open();
    await screen.findByTestId('tool-activity-all');
    let slow = () => {};
    host.hold = new Promise(resolve => { slow = resolve; });
    await user.click(screen.getByRole('radio', { name: '90 days' }));
    host.hold = null;
    await user.click(screen.getByRole('radio', { name: '24 hours' }));
    await screen.findByTestId('tool-activity-all');
    await act(async () => { slow(); await new Promise(resolve => { setTimeout(resolve, 20); }); });
    expect(screen.getByTestId('tool-activity-all')).toBeVisible();
  });

  it('gives a tool without words of its own the name the agents know', async () => {
    hostWith({ ...recorded(), per_tool: { im_send: stats(), new_tool: stats({ total_calls: 3 }) } });
    open();
    const tools = within(await screen.findByTestId('tool-activity-tools'));
    expect(tools.getByText('new_tool').tagName).toBe('CODE');
    expect(tools.queryByText('im_send')).toBeNull();
  });

  it('says that the numbers can’t be read, and keeps the ones it has', async () => {
    const user = userEvent.setup();
    const host = hostWith(recorded());
    host.fail.set('GET /api/pa/telemetry?days=7', { status: 500, body: {} });
    open();
    const unread = await screen.findByTestId('tool-activity-unread');
    expect(screen.queryByTestId('tool-activity-all')).toBeNull();
    expect(screen.queryByTestId('tool-activity-none')).toBeNull();
    await user.click(within(unread).getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('tool-activity-all');
    expect(screen.queryByTestId('tool-activity-unread')).toBeNull();
    host.fail.set('GET /api/pa/telemetry?days=7', { status: 500, body: {} });
    await user.click(screen.getByTestId('tool-activity-refresh'));
    expect(await screen.findByTestId('tool-activity-unread')).toBeInTheDocument();
    expect(row(screen.getByTestId('tool-activity-all'), 'Calls')).toMatch(/9$/);
  });
});
