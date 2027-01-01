/**
 * The Connectors page: what a connector's page can do and says. The Host is in
 * memory; its answers to checks and tests are the ones its own tests wrote.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyConnectorsChanged } from '../src/bots/connectors-changed.js';
import { BotPane } from '../src/botsv8/BotPane.js';
import { BotMcpSummary, ConnectorsPage } from '../src/connectors8/ConnectorsPage.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import { HOST_ANSWERS, TOKEN, iso, type ConnectorsHost } from './fixtures/connectors-host.js';
import { ADA, BEN, CODING, asked, bot, command, connectorsHost, inApp, openPage, server } from './connectors-page-utils.js';
import { choose } from './select.js';

let host: ConnectorsHost;
beforeEach(() => { __resetFeedback(); host = connectorsHost(); });

/** Answers the question that is open now, after reading it. */
async function answer(yes: boolean, says: RegExp) {
  await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
  const [question] = getSnapshot().confirms;
  expect(`${question!.title} ${question!.message}`).toMatch(says);
  await act(async () => { resolveConfirm(question!.id, yes); });
}
const toasts = () => getSnapshot().toasts.map(toast => [toast.title, toast.message].filter(Boolean).join(': '));
/** A line per event: kind, its bot (when there are several) and why, how it went. */
const events = () => screen.queryAllByTestId('conn8-event').map(row => ['.ui-row-label', '.ui-row-help', '[data-result]'].map(part => row.querySelector(part)?.textContent).filter(Boolean).join(' | '));
/** What a row of the list says in its tooltip and to a screen reader. */
const says = async (id: string, words: string) => expect(await screen.findByTestId(`conn8-row-${id}`)).toHaveAccessibleDescription(words);

function hostRefusalReasons(): string[] {
  const dir = join(__dirname, '../../host-go/internal/connector');
  const reasons = new Set<string>();
  // Validation errors, direct errors, and refusals logged before ingestion.
  const sources = [
    /\brefuse\(\s*"([^"]+)"/g,
    /\brefusedError\s*\{[^}]*?\breason:\s*"([^"]+)"/g,
    /\.noteRefusal\([^,]+,[^,]+,[^,]+,\s*"([^"]+)"/g,
  ];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.go') || file.endsWith('_test.go')) continue;
    const source = readFileSync(join(dir, file), 'utf8');
    for (const pattern of sources) {
      for (const match of source.matchAll(pattern)) reasons.add(match[1]!);
    }
  }
  return [...reasons].sort();
}

describe('the list', () => {
  it('one connector for a name: its bots, and its server', async () => {
    host.servers = [server('builds', 'Builds'), command('notes', 'Notes', '/opt/tools/search-mcp'), server('docs', 'Docs')];
    host.bind('ada', 'Builds', { lastEventAt: iso(120_000), recentEvents: [{ time: iso(120_000), kind: 'build.done', result: 'ok' }] });
    host.bind('ben', 'builds');
    host.bind('ben', 'Backup');
    const page = await openPage(host);
    await says('builds', 'Healthy · Events · MCP · 2 bots · 2 min ago');
    // One that wasn't looked at claims nothing.
    await says('docs', 'Not checked · MCP');
    await says('notes', 'Not used by agents yet · MCP');
    await says('inbound:backup', 'Events · 1 bot · No event yet');
    expect(within(await page.row('inbound:backup')).queryByRole('img')).toBeNull();
    expect(screen.getByTestId('conn8-coverage')).toHaveTextContent('2 bots · 1 coding session · 4 servers');
    expect(screen.getByTestId('conn8-coverage-left')).toHaveTextContent('Agents can’t use 1 more server yet.');
    // The filter is about what it does.
    await page.user.click(screen.getByTestId('conn8-filter-inbound'));
    expect(screen.queryByTestId('conn8-row-notes')).toBeNull();
    expect(screen.getByTestId('conn8-row-builds')).toBeVisible();
    await page.user.click(screen.getByTestId('conn8-filter-builtin'));
    expect(screen.queryByTestId('conn8-group-registered')).toBeNull();
  });

  it('says that there is none yet, and what couldn’t be read, with a way to try again', async () => {
    host.fail.set('GET /api/pa/bots/ben/connectors', { status: 500, body: { error: 'locked' } });
    const page = await openPage(host);
    const problem = await screen.findByRole('alert');
    expect(problem).toHaveTextContent('Ben');
    // Nothing is called empty while that isn't known.
    expect(screen.queryByTestId('conn8-empty')).toBeNull();
    await page.user.click(within(problem).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByTestId('conn8-empty')).toHaveTextContent('Add a script');
  });

  it('without a place of its own, in Settings, it picks in itself', async () => {
    host.servers = [server('docs', 'Docs'), server('mail', 'Mail')];
    render(inApp(<ConnectorsPage bots={[ADA]} sessions={[]} />).node);
    await userEvent.setup().click(await screen.findByTestId('conn8-row-mail'));
    await waitFor(() => expect(screen.getByTestId('conn8-detail')).toHaveAttribute('data-entry', 'mail'));
  });
});

describe('the parts of a connector', () => {
  it('are those of what it does, and the open one stays while it is open', async () => {
    host.servers = [server('docs', 'Docs')];
    host.bind('ada', 'Docs');
    const mine = host.bind('ben', 'Alarm');
    const page = await openPage(host, { at: 'docs' });
    const parts = () => within(screen.getByRole('navigation', { name: /^Parts of/ })).getAllByRole('button').map(part => [part.textContent, part.getAttribute('aria-pressed')].join(' '));
    expect(parts()).toEqual(['Bots true', 'Events false', 'Send one false', 'Server false', 'Agents false', 'Tools false']);
    // Whether the server answers is looked up as soon as its page is open.
    await waitFor(() => expect(asked(host, 'POST')).toEqual(['POST /api/connectors/docs/health']));
    await page.part('tools');
    expect(parts()).toContain('Tools true');
    await page.pick('inbound:alarm');
    expect(parts()).toEqual(['Bots true', 'Events false', 'Send one false']);
    expect(screen.getByTestId(`conn8-binding-${mine.id}`)).toBeVisible();
    await page.pick('gian-builtin');
    expect(parts()).toEqual(['Server true', 'Agents false', 'Tools false']);
  });
});

describe('a bot’s binding', () => {
  it('opens its connector, with the bot marked', async () => {
    host.bind('ada', 'Alarm');
    const builds = host.bind('ben', 'Builds');
    const page = await openPage(host, { binding: `ben:${builds.id}` });
    await waitFor(() => expect(page.detail()).toHaveAttribute('data-entry', 'inbound:builds'));
    expect(screen.getByTestId(`conn8-binding-${builds.id}`)).toHaveAttribute('data-marked', 'true');
  });

  it('that is gone says so, and the list is there', async () => {
    host.bind('ada', 'Alarm');
    const page = await openPage(host, { binding: 'ada:binding-77' });
    expect(await screen.findByTestId('connector-gone')).toBeVisible();
    await page.pick('inbound:alarm');
    expect(screen.queryByTestId('connector-gone')).toBeNull();
  });
});

describe('a connector that sends events', () => {
  it('has each bot with its last signs of life and may wake it or not', async () => {
    const mine = host.bind('ada', 'Builds', { lastHeartbeatAt: iso(20_000), recentEvents: [
      { time: iso(20_000), kind: 'heartbeat', result: 'ok' }, { time: iso(180_000), kind: 'build.done', result: 'ok' },
    ] });
    host.bind('ben', 'Builds', { wake: false });
    const onOpenBot = vi.fn();
    const page = await openPage(host, { onOpenBot });
    expect(screen.getByTestId(`conn8-life-${mine.id}`)).toHaveTextContent(/^Last event 3 min ago · Heartbeat \d+ s ago$/);
    expect(screen.getByTestId('conn8-life-binding-2')).toHaveTextContent('No event yet');
    const wake = screen.getByRole('switch', { name: 'Events wake Ada' });
    expect(wake).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Events wake Ben' })).not.toBeChecked();
    await page.user.click(wake);
    await waitFor(() => expect(wake).not.toBeChecked());
    expect(host.bindings[0]).toMatchObject({ wake: false, name: 'Builds' });
    // One that isn't saved goes back.
    host.fail.set(`PATCH /api/pa/bots/ada/connectors/${mine.id}`, { status: 500, body: { error: 'disk full' } });
    await page.user.click(wake);
    await waitFor(() => expect(toasts()).toEqual(['Couldn’t change it: disk full']));
    expect(wake).not.toBeChecked();
    await page.menu('Open bot', `conn8-menu-${mine.id}`);
    expect(onOpenBot).toHaveBeenCalledWith('ada');
  });

  it('shows how each event went, without a heartbeat among them', async () => {
    const at = (minutes: number) => iso(minutes * 60_000);
    host.bind('ada', 'Builds', { recentEvents: [
      { time: at(0), kind: 'build.done', result: 'refused', reason: 'rate_limited' }, { time: at(1), kind: 'heartbeat', result: 'ok' }, { time: at(2), kind: 'build.done', result: 'ok' }, { time: at(3), kind: 'build.done', result: 'pending' },
      { time: at(5), kind: 'build.done', result: 'refused', reason: 'rate_limited', count: 3 }, { time: at(6), kind: '', result: 'refused', reason: 'bad_json' },
      { time: at(7), kind: 'build.done', result: 'failed' }, { time: at(8), kind: 'build.done', result: 'ambiguous' }, { time: at(9), kind: 'build.done', result: 'repeated', count: 2 },
    ], lastHeartbeatAt: at(1) });
    host.bind('ben', 'Builds', { wake: false, recentEvents: [{ time: at(4), kind: 'build.failed', result: 'listed' }] });
    const page = await openPage(host);
    // One that was refused, or sent twice, is no news from it.
    expect(screen.getByTestId('conn8-life-binding-1')).toHaveTextContent('Last event 2 min ago · Heartbeat 1 min ago');
    await page.part('events');
    expect(events()).toEqual([
      'build.done | Ada · Too many in one minute | Refused', 'build.done | Ada | Delivered', 'build.done | Ada | Waiting', 'build.failed | Ben | Only listed',
      'build.done | Ada · Too many in one minute | Refused ×3', 'Unreadable | Ada · Not valid JSON | Refused', 'build.done | Ada · The bot couldn’t be woken. You can send it again. | Not delivered',
      'build.done | Ada · Gian stopped in the middle of it. Don’t send it again. | Maybe delivered', 'build.done | Ada | Repeated ×2',
    ]);
    expect(screen.getByTestId('conn8-events')).toHaveTextContent('Only listed: the bot wasn’t told, because events don’t wake it.');
    expect(within(screen.getByTestId('conn8-events')).getAllByRole('listitem')[0]!.querySelector('time')).toHaveAttribute('datetime', host.bindings[0]!.recentEvents![0]!.time);
  });

  it('every Host and documented reason for refusing one is in words', async () => {
    const reasons = hostRefusalReasons();
    host.bind('ada', 'Builds', { recentEvents: reasons.map((reason, index) => ({ time: iso(index * 1000), kind: 'x', result: 'refused', reason })) });
    await (await openPage(host, { bots: [ADA] })).part('events');
    const lines = events();
    expect(lines).toHaveLength(reasons.length);
    reasons.forEach((reason, index) => {
      expect(lines[index], `Missing UI copy for ${reason}`).toMatch(/^x \| (?!conn8)\S.* \| Refused$/);
      expect(lines[index]).not.toBe(`x | ${reason} | Refused`);
    });
    expect(new Set(lines).size).toBe(reasons.length);
    expect(reasons).toHaveLength(12);

    const doc = join(__dirname, '../../../docs/connectors-custom-api.md');
    if (existsSync(doc)) {
      const list = /with a `reason`: ([^.]+)\./.exec(readFileSync(doc, 'utf8'))?.[1];
      expect(list, 'Expected a refusal reason list in connectors-custom-api.md').toBeDefined();
      const documented = [...list!.matchAll(/`([^`]+)`/g)].map(found => found[1]!);
      expect(documented.sort()).toEqual(reasons);
    }
  });

  it('an event is on the page as soon as the Host says so, and only the last 20', async () => {
    const mine = host.bind('ada', 'Builds');
    await (await openPage(host, { bots: [ADA] })).part('events');
    expect(screen.getByTestId('conn8-events-none')).toHaveTextContent('No event yet');
    host.event(mine.id, { kind: 'build.done' });
    await waitFor(() => expect(events()).toEqual(['build.done | Delivered']));
    expect(screen.getByTestId('conn8-about')).toHaveTextContent('Last event just now');
    host.event(mine.id, { kind: 'heartbeat' });
    await waitFor(() => expect(screen.getByTestId('conn8-about')).toHaveTextContent('Heartbeat just now'));
    expect(events()).toHaveLength(1);
    for (let n = 0; n < 24; n += 1) host.event(mine.id, { kind: `n${n}`, result: 'refused', reason: 'rate_limited' });
    await waitFor(() => expect(events()[0]).toContain('n23'));
    expect(events()).toHaveLength(20);
  });

  it('is not read any more once the page is closed', async () => {
    host.bind('ada', 'Builds');
    const page = await openPage(host, { bots: [ADA] });
    page.view.unmount();
    const before = host.requests.length;
    act(() => notifyConnectorsChanged('ada'));
    await act(async () => { await Promise.resolve(); });
    expect(host.requests).toHaveLength(before);
  });

  it('says how near the limit is before it is hit', async () => {
    const mine = host.bind('ada', 'Builds');
    host.eventsLastMinute.ada = 7;
    await openPage(host, { bots: [ADA] });
    expect(screen.queryByTestId(`conn8-near-${mine.id}`)).toBeNull();
    host.event(mine.id, { kind: 'build.done' });
    await waitFor(() => expect(screen.getByTestId(`conn8-near-${mine.id}`)).toHaveTextContent('8 of 12 events in the last minute. More than 12 are refused.'));
    host.eventsLastMinute.ada = 11;
    host.event(mine.id, { kind: 'build.done' });
    await waitFor(() => expect(screen.getByTestId(`conn8-near-${mine.id}`)).toHaveTextContent('12 of 12 events in the last minute. More are refused.'));
  });

  it('Unbind asks first, and leaves the other bots', async () => {
    const [mine, other] = [host.bind('ada', 'Builds'), host.bind('ben', 'Builds')];
    const page = await openPage(host);
    await page.menu('Unbind…', `conn8-menu-${mine.id}`);
    await answer(false, /Unbind Ada from Builds\?.*stop working at once/);
    expect(asked(host, 'POST')).toEqual([]);
    await page.menu('Unbind…', `conn8-menu-${mine.id}`);
    await answer(true, /Unbind Ada/);
    await waitFor(() => expect(screen.queryByTestId(`conn8-binding-${mine.id}`)).toBeNull());
    expect(screen.getByTestId(`conn8-binding-${other.id}`)).toBeVisible();
    expect(asked(host, 'POST')).toEqual([`POST /api/pa/bots/ada/connectors/${mine.id}/revoke`]);
    expect(toasts()).toEqual(['Unbound Ada from Builds.']);
  });

  it('deleting it unbinds every bot', async () => {
    host.bind('ada', 'Builds');
    host.bind('ben', 'Builds');
    const page = await openPage(host);
    await page.menu('Delete…');
    await answer(true, /Delete Builds\?.*for all 2 bots/);
    await waitFor(() => expect(screen.queryByTestId('conn8-row-inbound:builds')).toBeNull());
    expect(host.bindings.every(binding => binding.revoked)).toBe(true);
  });
});

describe('a new token', () => {
  it('asks what will stop, shows it once, covered, and keeps it nowhere', async () => {
    const mine = host.bind('ada', 'Builds');
    const page = await openPage(host);
    await page.menu('New token…', `conn8-menu-${mine.id}`);
    await answer(false, /New token for Ada\?.*old one stops working at once.*send script goes on working/);
    expect(asked(host, 'POST')).toEqual([]);
    await page.menu('New token…', `conn8-menu-${mine.id}`);
    await answer(true, /New token/);
    const dialog = await screen.findByRole('dialog', { name: 'New token for Ada' });
    const token = `${TOKEN}-2`;
    expect(dialog).toHaveTextContent('it isn’t shown again');
    expect(document.body.textContent).not.toContain(token);
    await page.user.click(within(dialog).getByRole('button', { name: 'Copy: Token for Ada' }));
    expect(await navigator.clipboard.readText()).toBe(token);
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeVisible();
    await page.user.click(within(dialog).getByRole('button', { name: 'Show the token' }));
    expect(within(dialog).getByTestId('conn8-token-ada')).toHaveTextContent(token);
    // The curl command is the new one's.
    await page.user.click(within(dialog).getByRole('radio', { name: 'curl' }));
    expect(within(dialog).getByTestId('conn8-snippet')).toHaveTextContent('binding-1-v2');
    await page.user.click(within(dialog).getByTestId('conn8-new-token-done'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain(token);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(TOKEN);
  });

  it('a binding from before has no send script: a new token writes it', async () => {
    host.bind('ada', 'Builds', { send_command: undefined, curl_command: undefined });
    const page = await openPage(host, { bots: [ADA] });
    await page.part('send');
    expect(screen.queryByTestId('conn8-snippet')).toBeNull();
    expect(screen.getByTestId('conn8-send-none')).toHaveTextContent('A new token writes it.');
    await page.user.click(screen.getByTestId('conn8-send-token'));
    await answer(true, /New token/);
    expect(await screen.findByRole('dialog')).toHaveTextContent('/send');
  });

  it('that can’t be had is said, and nothing opens', async () => {
    const mine = host.bind('ada', 'Builds');
    host.fail.set(`POST /api/pa/bots/ada/connectors/${mine.id}/rotate`, { status: 500, body: { error: 'disk full' } });
    const page = await openPage(host, { bots: [ADA] });
    await page.menu('New token…', `conn8-menu-${mine.id}`);
    await answer(true, /New token/);
    await waitFor(() => expect(toasts()).toEqual(['Couldn’t get a new token: disk full']));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('how to send one', () => {
  it('the commands are the Host’s, for the bot that is picked, without a token in them', async () => {
    host.bind('ada', 'Builds');
    host.bind('ben', 'Builds');
    const page = await openPage(host);
    await page.part('send');
    const shown = () => screen.getByTestId('conn8-snippet').textContent!;
    expect(shown()).toBe(`printf '{"id":"%s","kind":"build.done","data":{"summary":"Build finished"}}' "$(date +%s)-$$" | '/data/gian test/bots/ada/connectors/binding-1/send'`);
    expect(screen.getByTestId('conn8-snippet-beat')).toHaveTextContent(`printf '{"id":"%s","kind":"heartbeat"}'`);
    await page.user.click(screen.getByRole('button', { name: 'Copy: Event' }));
    expect(await navigator.clipboard.readText()).toBe(shown());
    choose(screen.getByRole('combobox', { name: 'Bot it is for' }), 'For Ben');
    expect(shown()).toContain('/bots/ben/connectors/binding-2/send');
    await page.user.click(screen.getByRole('radio', { name: 'curl' }));
    expect(shown()).toContain(`curl -sS --fail --noproxy '*' --unix-socket '/data/gian test/run/gian-tool-v1.sock' -H @'/data/gian test/bots/ben/connectors/binding-2/binding-2-v1'`);
    expect(document.body.innerHTML).not.toMatch(/pa1_|Bearer/);
  });

  it('JSON is one, with what is allowed and the limits', async () => {
    host.bind('ada', 'Builds');
    host.limits = { ...host.limits, events_per_minute: 30, event_bytes: 32768, data_bytes: 24000 };
    const page = await openPage(host, { bots: [ADA] });
    await page.part('send');
    await page.user.click(screen.getByRole('radio', { name: 'JSON' }));
    expect(JSON.parse(screen.getByTestId('conn8-snippet').textContent!)).toEqual({ id: 'build-1042', kind: 'build.done', data: { summary: 'Build finished' } });
    expect(JSON.parse(screen.getByTestId('conn8-snippet-beat').textContent!)).toEqual({ id: 'beat-1042', kind: 'heartbeat' });
    expect(within(screen.getByTestId('conn8-fields')).getAllByText(/./, { selector: 'code' }).map(field => field.textContent)).toEqual(['id', 'kind', 'data', 'thread_key']);
    expect(screen.getByTestId('conn8-fields')).toHaveTextContent('up to 24,000 bytes');
    expect(screen.getByTestId('conn8-send-limits')).toHaveTextContent('Up to 30 events a minute for each bot, 32 KB each.');
  });
});

describe('an MCP server', () => {
  it('a command: looked up when its page opens, started only by Test', async () => {
    host.servers = [command('notes', 'Notes', '/opt/tools/search-mcp --stdio')];
    host.checks.notes = HOST_ANSWERS.health_command!;
    host.tests.notes = HOST_ANSWERS.test_command!;
    const page = await openPage(host);
    const health = screen.getByTestId('conn8-health');
    await waitFor(() => expect(health).toHaveAttribute('data-health', 'found'));
    expect(health).toHaveTextContent('Command foundChecked');
    expect(health).not.toHaveTextContent('Healthy');
    expect(health).toHaveTextContent('What Test startsTest starts this command once, lists its tools and stops it./opt/tools/search-mcp --stdio');
    expect(screen.getByTestId('conn8-env-missing')).toHaveTextContent('PROBE_NOT_SET isn’t set where Gian runs');
    await page.part('tools');
    expect(screen.getByTestId('conn8-tools')).toHaveTextContent('Not known yet. Test lists them.');
    expect(asked(host, 'POST')).toEqual(['POST /api/connectors/notes/health']);
    await page.part('server');
    await page.user.click(screen.getByTestId('conn8-test'));
    await waitFor(() => expect(screen.getByTestId('conn8-health')).toHaveAttribute('data-health', 'alive'));
    expect(screen.getByTestId('conn8-note').textContent).toBe('It works: 2 tools. Agents can’t use commands yet.');
    await page.part('tools');
    expect(screen.getByTestId('conn8-tools')).toHaveTextContent('Tools (2)oneFirst tooltwo');
    // Agents can't have it: nobody is offered a switch for it.
    await page.part('agents');
    expect(screen.getByTestId('conn8-mcp-coverage')).toHaveTextContent('Agents can’t use commands yet');
    expect(within(screen.getByTestId('conn8-mcp-coverage')).queryByRole('switch')).toBeNull();
    // Nor does the list say that all is well, but it does say when something is wrong.
    await says('notes', 'Not used by agents yet · MCP');
    host.checks.notes = HOST_ANSWERS.health_command_missing!;
    await page.part('server');
    await page.user.click(screen.getByTestId('conn8-check'));
    await waitFor(() => says('notes', 'Not working · MCP'));
  });

  it.each([
    ['health_command_missing', 'Not working', /The command isn’t there/],
    ['health_http_refused', 'Not working', /Nothing answers at this address/],
    ['health_http_sign_in', 'Not working', /It wants a sign-in \(HTTP 401\)/],
    ['health_http_certificate', 'Not working', /Its certificate isn’t trusted/],
    ['health_http_misconfigured', 'Check the settings', /./],
  ])('%s: says what is wrong', async (key, state, why) => {
    host.servers = [server('docs', 'Docs')];
    host.checks.docs = HOST_ANSWERS[key]!;
    await openPage(host);
    await waitFor(() => expect(screen.getByTestId('conn8-health')).toHaveTextContent(state));
    expect(screen.getByTestId('conn8-note')).toHaveTextContent(why);
    expect(screen.getByTestId('conn8-note').textContent).not.toContain('conn8.');
    await says('docs', `${state} · MCP`);
  });

  it.each([
    ['streamable-http', 'It works: 1 tool.'],
    ['sse', 'It works: 1 tool. Agents can’t use this older kind of address (SSE) yet.'],
  ] as const)('tested at an address (%s): %s', async (transport, words) => {
    host.servers = [server('docs', 'Docs', { transport })];
    host.tests.docs = { ...HOST_ANSWERS.test_command!, tools: [{ name: 'one' }] };
    const page = await openPage(host);
    await waitFor(() => expect(screen.getByTestId('conn8-health')).toHaveAttribute('data-health', 'alive'));
    await page.user.click(screen.getByTestId('conn8-test'));
    await waitFor(() => expect(screen.getByTestId('conn8-note').textContent).toBe(words));
  });

  it('a test that is running says so, and isn’t started twice', async () => {
    host.servers = [server('docs', 'Docs')];
    const page = await openPage(host);
    const test = screen.getByTestId('conn8-test');
    await waitFor(() => expect(screen.getByTestId('conn8-health')).toHaveAttribute('data-health', 'alive'));
    const checked = asked(host, 'POST').length;
    act(() => { test.click(); test.click(); screen.getByTestId('conn8-check').click(); });
    expect(test).toHaveTextContent('Testing');
    expect(test).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(test).toHaveTextContent(/^Test$/));
    expect(asked(host, 'POST').slice(checked)).toEqual(['POST /api/connectors/docs/test']);
    // The Host itself can't be asked: that is not the server's fault.
    host.fail.set('POST /api/connectors/docs/test', { status: 502, body: { error: 'try later' } });
    await page.user.click(test);
    await waitFor(() => expect(screen.getByTestId('conn8-note')).toHaveTextContent('try later'));
    expect(screen.getByTestId('conn8-health')).toHaveAttribute('data-health', 'alive');
  });

  it('says which agent’s sessions go without the tools, and doesn’t list them', async () => {
    host.servers = [server('docs', 'Docs')];
    const page = await openPage(host, { sessions: [CODING, { ...CODING, id: 's-pi', name: 'Look around', executor: 'works.earendil.pi', proxy_plugin_id: null }] });
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line')).toHaveTextContent(/Sessions of Pi don’t\.$/);
    expect(screen.getByTestId('conn8-mcp-coverage')).toHaveTextContent('Refactor the store');
    expect(screen.getByTestId('conn8-mcp-coverage')).not.toHaveTextContent('Look around');
  });

  it('one at an address is for every agent, and a bot can go without', async () => {
    host.servers = [server('docs', 'Docs')];
    const page = await openPage(host);
    await page.part('agents');
    const agents = within(screen.getByTestId('conn8-mcp-coverage'));
    expect(screen.getByTestId('conn8-mcp-coverage')).toHaveTextContent('Refactor the storeCoding session');
    await page.user.click(agents.getByRole('switch', { name: /Ben/ }));
    await waitFor(() => expect(host.optOuts.ben).toEqual(['docs']));
    expect(screen.getByTestId('conn8-coverage')).toHaveTextContent('1 bot');
    host.fail.set('PUT /api/pa/bots/ada/mcp-opt-outs', { status: 500, body: { error: 'disk full' } });
    await page.user.click(agents.getByRole('switch', { name: /Ada/ }));
    await waitFor(() => expect(toasts().join()).toContain('disk full'));
    expect(agents.getByRole('switch', { name: /Ada/ })).toBeChecked();
  });

  it('is switched off and on, and deleted, from its menu', async () => {
    host.servers = [server('docs', 'Docs')];
    host.bind('ada', 'Docs');
    const page = await openPage(host);
    await page.menu('Disable');
    await waitFor(() => expect(host.servers[0]!.enabled).toBe(false));
    expect(screen.getByTestId('conn8-status')).toHaveTextContent('Disabled');
    await page.part('server');
    expect(screen.getByTestId('conn8-test')).toBeDisabled();
    await page.menu('Enable');
    await waitFor(() => expect(host.servers[0]!.enabled).toBe(true));
    // It also sends events: only the server goes.
    await page.menu('Delete the MCP server…');
    await answer(true, /goes on sending events/);
    await waitFor(() => expect(screen.queryByTestId('conn8-row-docs')).toBeNull());
    expect(screen.getByTestId('conn8-row-inbound:docs')).toBeVisible();
    expect(host.bindings[0]!.revoked).toBeFalsy();
  });
});

describe('Edit', () => {
  it('changes the server and every bot’s binding together, and the scripts go on', async () => {
    host.servers = [command('builds', 'Builds', '/opt/tools/mcp --stdio')];
    host.bind('ada', 'Builds');
    host.bind('ben', 'Builds');
    const page = await openPage(host);
    await page.menu('Edit…');
    const dialog = within(screen.getByRole('dialog', { name: 'Edit Builds' }));
    expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveFocus();
    expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveAccessibleDescription('Changes for all its bots. Scripts go on working.');
    await page.user.clear(dialog.getByRole('textbox', { name: 'Name' }));
    await page.user.type(dialog.getByRole('textbox', { name: 'Name' }), 'Nightly');
    await page.user.type(dialog.getByRole('textbox', { name: 'Description (optional)' }), 'Every night');
    await page.user.click(dialog.getByRole('radio', { name: 'Bell' }));
    await page.user.clear(dialog.getByRole('textbox', { name: 'Command' }));
    await page.user.type(dialog.getByRole('textbox', { name: 'Command' }), "/opt/tools/mcp --folder '/data/my builds'");
    await page.user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(host.servers[0]).toMatchObject({ name: 'Nightly', description: 'Every night', icon: 'bell', command: '/opt/tools/mcp', args: ['--folder', '/data/my builds'] });
    expect(host.bindings.map(binding => [binding.name, binding.description, binding.icon, binding.credential_version])).toEqual([
      ['Nightly', 'Every night', 'bell', 'binding-1-v1'], ['Nightly', 'Every night', 'bell', 'binding-2-v1'],
    ]);
    expect(page.detail()).toHaveTextContent('Every night');
  });

  it('puts everything back when one bot can’t have the new name', async () => {
    host.servers = [server('builds', 'Builds')];
    host.bind('ada', 'Builds');
    const second = host.bind('ben', 'Builds');
    const page = await openPage(host);
    host.fail.set(`PATCH /api/pa/bots/ben/connectors/${second.id}`, { status: 409, body: { error: 'conflict: Ben has one' } });
    await page.menu('Edit…');
    const dialog = within(screen.getByRole('dialog'));
    await page.user.type(dialog.getByRole('textbox', { name: 'Name' }), ' 2');
    await page.user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await screen.findByTestId('conn8-edit-error')).toHaveTextContent('Nothing was changed: conflict: Ben has one');
    expect([host.servers[0]!.name, ...host.bindings.map(binding => binding.name)]).toEqual(['Builds', 'Builds', 'Builds']);
    // What was typed is still there.
    expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('Builds 2');
  });

  it('doesn’t take the name of another one or of Gian’s own', async () => {
    host.servers = [server('docs', 'Docs'), server('mail', 'Mail')];
    const page = await openPage(host);
    await page.menu('Edit…');
    const name = screen.getByRole('textbox', { name: 'Name' });
    for (const [taken, why] of [['mail ', 'There is already a connector named Mail.'], ['browser use', 'Gian has one with this name itself.'], [' ', 'Give it a name.']] as const) {
      await page.user.clear(name);
      await page.user.type(name, taken);
      await page.user.click(screen.getByRole('button', { name: 'Save' }));
      expect(name).toHaveAccessibleDescription(expect.stringContaining(why));
      expect(name).toHaveFocus();
    }
    expect(asked(host, 'PATCH')).toEqual([]);
  });
});

describe('a bot’s settings', () => {
  it('list the servers with what is known, and what this bot has', async () => {
    host.servers = [server('docs', 'Docs'), command('notes', 'Notes', '/opt/tools/mcp'), server('old', 'Old', { enabled: false })];
    render(inApp(<BotMcpSummary bot={bot('ada', 'Ada', { mcpOptOuts: ['docs'] })} />).node);
    const lines = () => within(screen.getByTestId('gear-mcp-summary')).getAllByRole('listitem').map(line => line.textContent);
    // Until the Host has answered nothing is claimed.
    expect(lines()).toEqual(['Gian Built-in MCPNot checkedAlways on', 'Browser UseNot checked', 'Computer UseNot checked']);
    await waitFor(() => expect(lines()).toEqual([
      'Gian Built-in MCPHealthyAlways on', 'Browser UseHealthyOn', 'Computer UseDisabledDisabled',
      'DocsNot checkedOff', 'NotesNot checkedNot used by agents yet', 'OldDisabledDisabled',
    ]));
  });
});

describe('a bot’s Plugins', () => {
  it('has the last event of each of its connectors, live, and no heartbeat', async () => {
    const mine = host.bind('ada', 'Builds', { recentEvents: [{ time: iso(1_000), kind: 'heartbeat', result: 'ok' }, { time: iso(300_000), kind: 'build.failed', result: 'ok' }] });
    host.bind('ada', 'Alarm', { wake: false });
    const none = () => undefined;
    render(inApp(<BotPane bot={ADA} detail={null} tab="plugin" openWorkerId={null} onOpenWorker={none} onOpenSession={none} onOpenMemory={none} />).node);
    await screen.findByTestId(`botpane-connector-${mine.id}`);
    const lines = () => within(screen.getByTestId('botpane-connectors')).getAllByRole('listitem').map(line => line.textContent);
    expect(lines()).toEqual(['Buildsbuild failed · 5 min agoWakes bot', 'AlarmNo event yetOnly listed']);
    host.event(mine.id, { kind: 'build.done' });
    await waitFor(() => expect(lines()[0]).toMatch(/^Buildsbuild done · /));
  });
});

it('nobody else’s binding is touched by what a page about other bots shows', async () => {
  host.bind('ada', 'Builds');
  await openPage(host, { bots: [BEN], sessions: [CODING] });
  expect(screen.queryByTestId('conn8-row-inbound:builds')).toBeNull();
  expect(asked(host, 'GET').filter(call => call.includes('/bots/ada/'))).toEqual([]);
});
