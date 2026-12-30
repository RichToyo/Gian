/**
 * Which agent may use which MCP server (v0.8.6): one switch for each agent and
 * server, on a Host that has them. The answers are recorded from that Host
 * (fixtures/agent-permissions-host.json). The page on an older Host is in
 * connectors-page.test.tsx; here is only how the two are told apart.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateAgentCache } from '../src/api.js';
import { notifyConnectorsChanged } from '../src/bots/connectors-changed.js';
import type { BotView } from '../src/bots/bots-client.js';
import { __resetAgentPermissionsForTests } from '../src/connectors8/agent-permissions.js';
import { useBotSwitchNotice } from '../src/connectors8/bot-switch-notice.js';
import { AGENTS_PLACE, BotMcpSummary } from '../src/connectors8/ConnectorsPage.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { PERMISSION_ANSWERS, connectorsFetch, type ConnectorsHost } from './fixtures/connectors-host.js';
import { ADA, BEN, asked, bot, command, connectorsHost, inApp, openPage, server } from './connectors-page-utils.js';
import { mockFetch } from './setup.js';

const PATH = '/api/mcp/agent-permissions';
const AGENTS = [{ id: 'cc', name: 'Claude Code' }, { id: 'cx', name: 'Codex' }];
let host: ConnectorsHost;
/** Answers that wait: "METHOD path" → what lets it go. */
let held: Map<string, Promise<void>>;
let offline: boolean;

beforeEach(() => {
  localStorage.clear();
  __resetFeedback();
  __resetAgentPermissionsForTests();
  invalidateAgentCache();
  host = connectorsHost();
  held = new Map();
  offline = false;
  const answer = connectorsFetch(host, url => (url.startsWith('/api/agents') ? new Response(JSON.stringify({ agents: AGENTS.map(agent => ({ ...agent, proxy: 'claude', enabled: agent.id !== 'cx-off' })) })) : null));
  mockFetch(async (input, init) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`;
    if (offline) throw new TypeError('Failed to fetch');
    const reply = await answer(input, init);
    await held.get(key);
    return reply;
  });
  host.gateway = true;
  host.agents = [...AGENTS];
  host.servers = [command('notes', 'Notes', '/opt/tools/search-mcp'), server('docs', 'Docs')];
  Object.assign(host.computerUse!, { enabled: true });
});

/** Keeps an answer back until it is called. */
function hold(method: string, path = PATH): () => Promise<void> {
  let go = () => {};
  held.set(`${method} ${path}`, new Promise(done => { go = done; }));
  return async () => { held.delete(`${method} ${path}`); await act(async () => { go(); await Promise.resolve(); }); };
}
const switchOf = (source: string, agent: string) => screen.getByTestId(`conn8-perm-${source}-${agent}`);
const isOn = (source: string, agent: string) => switchOf(source, agent).getAttribute('aria-checked') === 'true';
const saves = () => host.requests.filter(({ method, path }) => method === 'PUT' && path === PATH).map(({ body }) => body);
const reads = () => host.requests.filter(({ method, path }) => method === 'GET' && path === PATH).length;
const toasts = () => getSnapshot().toasts.map(toast => [toast.title, toast.message].filter(Boolean).join(': '));
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); await Promise.resolve(); });

async function openAgents(props: Parameters<typeof openPage>[1] = {}) {
  const page = await openPage(host, props);
  await page.user.click(await page.row('agents'));
  await screen.findByTestId('conn8-agents');
  return page;
}

it('the stand-in answers as the Host did', () => {
  const said = PERMISSION_ANSWERS;
  const { agents, sources } = said.matrix!.body as { agents: Array<{ agent_id: string; name: string }>; sources: Array<{ source_id: string; name: string }> };
  host.agents = agents.map(({ agent_id: id, name }) => ({ id, name }));
  host.servers = [server('web', 'Web'), ...sources.slice(2).map(({ source_id: id, name }) => command(id, name, '/opt/tools/mcp'))];
  const ask = (method: string, body?: object) => {
    const { status, body: answer } = host.respond(PATH, { method, ...(body && { body: JSON.stringify(body) }) })!;
    return { status, body: answer };
  };
  const as = (key: string) => ({ status: said[key]!.status, body: said[key]!.body });
  expect(ask('GET')).toEqual(as('matrix'));
  expect(ask('PUT', { source_id: 'notes', agent_id: 'ag-seed', enabled: false })).toEqual(as('off'));
  expect(ask('PUT', { source_id: 'browser', agent_id: 'ag-seed', enabled: false })).toEqual(as('browser_off'));
  expect(ask('GET')).toEqual(as('matrix_after'));
  expect(ask('PUT', { source_id: 'notes', agent_id: 'ag-seed', enabled: true })).toEqual(as('on'));
  expect(ask('PUT', { source_id: 'web', agent_id: 'ag-seed', enabled: false })).toEqual(as('http_source'));
  expect(ask('PUT', { source_id: 'browser-use', agent_id: 'ag-seed', enabled: false })).toEqual(as('page_id'));
  expect(ask('PUT', { source_id: 'nobody', agent_id: 'ag-seed', enabled: false })).toEqual(as('unknown'));
  expect(ask('PUT', { source_id: 'notes', agent_id: 'ag-seed', enabled: false, more: 1 })).toEqual(as('extra'));
  host.agents = null;
  expect(ask('GET')).toEqual({ status: 404, body: '404 page not found\n' });
});

describe('the list', () => {
  it('has one switch for each agent and server, and nothing for bots or sessions', async () => {
    host.agentsWithout = { browser: ['cx'], notes: ['cc'] };
    const page = await openAgents();
    const table = await screen.findByRole('table', { name: 'Agents' });
    expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Browser Use', 'Computer Use', 'Notes']);
    expect(within(table).getAllByRole('rowheader').map(cell => cell.textContent)).toEqual([expect.stringMatching(/Claude Code$/), expect.stringMatching(/Codex$/)]);
    expect(within(table).getAllByRole('switch').map(one => `${one.getAttribute('aria-label')} ${one.getAttribute('aria-checked')}`)).toEqual([
      'Browser Use · Claude Code true', 'Computer Use · Claude Code true', 'Notes · Claude Code false',
      'Browser Use · Codex false', 'Computer Use · Codex true', 'Notes · Codex true',
    ]);
    expect(await page.row('agents')).toHaveAccessibleDescription('2 agents · 2 switched off');
    expect(screen.queryByTestId('conn8-coverage')).toBeNull();
    // The same switches are on the server's own page, for that server.
    await page.pick('browser-use');
    await page.part('agents');
    const part = page.in('conn8-mcp-coverage');
    expect(part.getAllByRole('switch').map(one => one.getAttribute('aria-label'))).toEqual(['Browser Use · Claude Code', 'Browser Use · Codex']);
    expect(isOn('browser-use', 'cx')).toBe(false);
    for (const gone of ['Ada', 'Ben', 'Refactor the store']) expect(part.queryByText(gone)).toBeNull();
    // Computer Use has no parts: they stand on its page.
    await page.pick('computer-use');
    expect(page.in('conn8-mcp-coverage').getAllByRole('switch')).toHaveLength(2);
  });

  it('leads from a server’s name to its page, and is not there under Events', async () => {
    const page = await openAgents();
    await page.user.click(await screen.findByTestId('conn8-perm-open-notes'));
    expect(page.detail()).toHaveAttribute('data-entry', 'notes');
    await page.user.click(screen.getByTestId('conn8-filter-inbound'));
    expect(screen.queryByTestId('conn8-row-agents')).toBeNull();
  });

  it('puts one agent under the other where the servers have no room beside each other', async () => {
    const widths: Array<(width: number) => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(seen: ResizeObserverCallback) { widths.push(width => seen([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver)); }
      observe() {} disconnect() {} unobserve() {}
    });
    try {
      await openAgents();
      await screen.findByRole('table');
      act(() => widths.at(-1)!(463));
      expect(screen.queryByRole('table')).toBeNull();
      expect(within(screen.getByTestId('conn8-perm-agent-cx')).getAllByRole('switch').map(one => one.getAttribute('aria-label'))).toEqual(['Browser Use · Codex', 'Computer Use · Codex', 'Notes · Codex']);
      act(() => widths.at(-1)!(464));
      expect(screen.getByRole('table')).toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('a switch', () => {
  it('shows at once, is saved with the click, and only for that agent', async () => {
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-browser-use-cc');
    const go = hold('PUT');
    await page.user.click(switchOf('browser-use', 'cc'));
    expect(isOn('browser-use', 'cc')).toBe(false);
    await go();
    // The Host's name for it.
    expect(saves()).toEqual([{ source_id: 'browser', agent_id: 'cc', enabled: false }]);
    expect([isOn('browser-use', 'cc'), isOn('browser-use', 'cx'), isOn('notes', 'cc')]).toEqual([false, true, true]);
    // Nothing is written for a bot, and the server stays on for everybody.
    expect(asked(host, 'PUT', 'PATCH', 'POST').filter(call => !call.includes(PATH) && !call.endsWith('/health'))).toEqual([]);
    // By the keyboard, and back.
    switchOf('browser-use', 'cc').focus();
    await page.user.keyboard(' ');
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(isOn('browser-use', 'cc')).toBe(true);
    expect(toasts()).toEqual([]);
  });

  it.each([
    ['it refuses', () => host.fail.set(`PUT ${PATH}`, { status: 500, body: { error: 'the disk is full' } }), 'Notes is still on for Codex: the disk is full'],
    ['the agent is gone', () => { host.agents = [AGENTS[0]!]; }, 'Notes is still on for Codex: The agent or the server isn’t there any more.'],
    ['it can’t be reached', () => { offline = true; }, 'Notes is still on for Codex: Failed to fetch'],
  ])('goes back and says why when %s', async (_, break_, words) => {
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-notes-cx');
    break_();
    const before = reads();
    await page.user.click(switchOf('notes', 'cx'));
    await waitFor(() => expect(toasts()).toEqual([words]));
    // Read again: the page may have been old.
    if (!offline) await waitFor(() => expect(reads()).toBeGreaterThan(before));
    if (host.agents!.length === 1) await waitFor(() => expect(screen.queryByTestId('conn8-perm-notes-cx')).toBeNull());
    else expect(isOn('notes', 'cx')).toBe(true);
  });

  it('that couldn’t be turned on is still off', async () => {
    host.agentsWithout = { notes: ['cx'] };
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-notes-cx');
    host.fail.set(`PUT ${PATH}`, { status: 500, body: { error: 'the disk is full' } });
    await page.user.click(switchOf('notes', 'cx'));
    await waitFor(() => expect(toasts()).toEqual(['Notes is still off for Codex: the disk is full']));
    expect(isOn('notes', 'cx')).toBe(false);
  });

  it('clicked quickly: the last click is what is saved, one after another', async () => {
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-notes-cc');
    const go = hold('PUT');
    await page.user.click(switchOf('notes', 'cc')); // off, on its way
    await page.user.click(switchOf('notes', 'cc')); // on, passed over
    await page.user.click(switchOf('notes', 'cc')); // off
    await page.user.click(switchOf('notes', 'cx')); // another one waits for none of them
    expect(isOn('notes', 'cc')).toBe(false);
    expect(saves().map(body => (body as { agent_id: string }).agent_id)).toEqual(['cc', 'cx']);
    await go();
    await waitFor(() => expect(saves()).toHaveLength(3));
    expect(saves()[2]).toEqual({ source_id: 'notes', agent_id: 'cc', enabled: false });
    expect(host.agentsWithout.notes!.sort()).toEqual(['cc', 'cx']);
    expect([isOn('notes', 'cc'), isOn('notes', 'cx')]).toEqual([false, false]);
  });

  it('a refused click that somebody already took back is not reported', async () => {
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-notes-cc');
    const go = hold('PUT');
    host.fail.set(`PUT ${PATH}`, { status: 500, body: { error: 'the disk is full' } });
    await page.user.click(switchOf('notes', 'cc'));
    await page.user.click(switchOf('notes', 'cc'));
    await go();
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(isOn('notes', 'cc')).toBe(true);
    expect(toasts()).toEqual([]);
  });

  it('is not undone by a list that was asked for before', async () => {
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-notes-cc');
    const go = hold('GET');
    await focus();
    await page.user.click(switchOf('notes', 'cc'));
    await waitFor(() => expect(host.agentsWithout.notes).toEqual(['cc']));
    await go();
    expect(isOn('notes', 'cc')).toBe(false);
    // A later one counts, also when somebody else changed it.
    host.agentsWithout = {};
    await focus();
    await waitFor(() => expect(isOn('notes', 'cc')).toBe(true));
  });
});

describe('a switch says only what is wished', () => {
  const trouble = (id: string) => screen.queryByTestId(`conn8-perm-trouble-${id}`)?.textContent ?? null;

  it('a server that is off for everyone, or doesn’t work, says so beside it', async () => {
    host.servers.push(command('old', 'Old', '/opt/tools/old-mcp', { enabled: false }), command('mail', 'Mail', '/opt/tools/mail-mcp'));
    // Nobody opened the page of this one.
    host.checks.mail = { ...host.checks.mail, state: 'unreachable', reason: 'command not found' };
    host.browserUse = { ...host.browserUse, driver: 'unavailable' };
    const page = await openAgents();
    await waitFor(() => expect([trouble('browser-use'), trouble('computer-use'), trouble('notes'), trouble('mail'), trouble('old')]).toEqual(['Not working', null, null, 'Not working', 'Off for everyone']));
    const old = switchOf('old', 'cc');
    // It is on, drawn as one that does nothing now, and can still be switched.
    expect(old).toHaveAttribute('aria-checked', 'true');
    expect(old).toHaveClass('is-idle');
    expect(old).toHaveAccessibleDescription('Off for everyone');
    expect(switchOf('computer-use', 'cc')).not.toHaveClass('is-idle');
    await page.user.click(old);
    await waitFor(() => expect(saves()).toEqual([{ source_id: 'old', agent_id: 'cc', enabled: false }]));
    // Nothing here switches a server on or off for everybody.
    expect(asked(host, 'PATCH')).toEqual([]);
    await page.pick('old');
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line').textContent).toBe('Off for everyone: no agent has it now. The switches stay as you set them.');
    expect(switchOf('old', 'cx')).toHaveAccessibleDescription(/^Off for everyone/);
  });

  it.each([
    ['Off for everyone', { enabled: false }, {}],
    ['Emergency stop', {}, { emergency_stopped: true }],
    ['Not installed', {}, { installed: false }],
    ['Not working', { broker_available: false }, {}],
    ['Permissions missing', {}, { permissions: { accessibility: true, screen_recording: 'denied' } }],
    ['Permissions missing', {}, { permissions: { accessibility: false, screen_recording: 'granted' } }],
    [null, {}, {}],
  ])('Computer Use: %s', async (words, more, status) => {
    Object.assign(host.computerUse!, more);
    Object.assign(host.computerUse!.status as object, { daemon_running: true, permissions: { accessibility: true, screen_recording: 'granted' }, ...status });
    await openAgents();
    await screen.findByTestId('conn8-perm-computer-use-cc');
    await waitFor(() => expect(trouble('computer-use')).toBe(words));
  });

  it('an agent that is disabled keeps its switches, drawn as ones that do nothing now', async () => {
    host.agents!.push({ id: 'cx-off', name: 'Gemini' });
    AGENTS.push({ id: 'cx-off', name: 'Gemini' });
    try {
      await openAgents();
      const row = await screen.findByTestId('conn8-perm-agent-cx-off');
      await waitFor(() => expect(row).toHaveTextContent('Disabled'));
      expect(switchOf('notes', 'cx-off')).toHaveClass('is-idle');
      expect(switchOf('notes', 'cc')).not.toHaveClass('is-idle');
      expect(screen.getByTestId('conn8-perm-agent-cc')).not.toHaveTextContent('Disabled');
    } finally { AGENTS.pop(); }
  });

  it('a server at an address has no switch, and that is said', async () => {
    host.servers.push(server('sse', 'Feed', { transport: 'sse' }), server('off', 'Archive', { enabled: false }));
    const page = await openAgents();
    // Not the one agents can't use, nor the one that is off.
    expect((await screen.findByTestId('conn8-perm-always')).textContent).toBe('For every agent, without a switch: Gian Built-in MCP and Docs.');
    await page.pick('docs');
    await page.part('agents');
    expect(screen.getByTestId('conn8-mcp-coverage').textContent).toBe('AgentsEvery agent has it. A server at an address can’t be switched off for a single agent.');
    await page.pick('off');
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line').textContent).toBe('Off for everyone: no agent has it now.');
    await page.pick('sse');
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line').textContent).toBe('Agents can’t use this older kind of address (SSE) yet, so none gets its tools.');
    await page.pick('gian-builtin');
    await page.part('agents');
    expect(page.in('conn8-mcp-coverage').queryByRole('switch')).toBeNull();
  });
});

describe('the list is read again', () => {
  it('when the window is in front, after a reconnect and with the servers, and never while the page is closed', async () => {
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-notes-cc');
    host.agentsWithout = { notes: ['cc'] };
    await focus();
    await waitFor(() => expect(isOn('notes', 'cc')).toBe(false));
    host.agentsWithout = {};
    act(() => notifyConnectorsChanged(null));
    await waitFor(() => expect(isOn('notes', 'cc')).toBe(true));
    // A server that was added somewhere else comes with its switches and its page.
    host.servers.push(command('mail', 'Mail', '/opt/tools/mail-mcp'));
    await focus();
    expect(await screen.findByTestId('conn8-perm-mail-cx')).toBeInTheDocument();
    expect(await screen.findByTestId('conn8-perm-open-mail')).toBeInTheDocument();
    const servers = () => asked(host, 'GET').filter(call => call === 'GET /api/connectors').length;
    const known = servers();
    await focus();
    expect(servers()).toBe(known);
    page.view.unmount();
    const before = host.requests.length;
    await focus();
    act(() => notifyConnectorsChanged(null));
    expect(host.requests.length).toBe(before);
  });

  it('not on a timer', async () => {
    await openAgents();
    await screen.findByTestId('conn8-perm-notes-cc');
    const before = reads();
    vi.useFakeTimers();
    try { await act(async () => { await vi.advanceTimersByTimeAsync(600_000); }); } finally { vi.useRealTimers(); }
    expect(reads()).toBe(before);
  });

  it('and what was there stays when that fails', async () => {
    const page = await openAgents();
    await screen.findByTestId('conn8-perm-notes-cc');
    offline = true;
    await focus();
    expect(await screen.findByTestId('conn8-perm-failed')).toHaveTextContent('Couldn’t read which agent has what: Failed to fetch');
    expect(isOn('notes', 'cc')).toBe(true);
    offline = false;
    await page.user.click(within(screen.getByTestId('conn8-perm-failed')).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByTestId('conn8-perm-failed')).toBeNull());
  });
});

describe('without a list', () => {
  it('while it is read, nothing is claimed', async () => {
    const go = hold('GET');
    render(inApp(<BotMcpSummary bot={ADA} />).node);
    await waitFor(() => expect(screen.getByTestId('gear-mcp-summary')).toHaveTextContent('Notes'));
    expect(screen.getByTestId('gear-mcp-summary').textContent).not.toMatch(/On|Off/);
    await go();
    await waitFor(() => expect(screen.getByTestId('gear-mcp-summary').textContent).toMatch(/NotesNot checkedOn/));
  });

  it('that the Host couldn’t read, it says so there', async () => {
    host.fail.set(`GET ${PATH}`, { status: 500, body: { error: 'failed to load MCP permissions' } });
    const page = await openAgents();
    expect(screen.getByTestId('conn8-perm-failed')).toHaveTextContent('Couldn’t read which agent has what: failed to load MCP permissions');
    expect(page.in('conn8-agents').queryByRole('switch')).toBeNull();
    await page.user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('conn8-perm-notes-cc')).toBeInTheDocument();
  });

  it('with no agent, it says where to add one', async () => {
    host.agents = [];
    await openAgents();
    expect(await screen.findByTestId('conn8-perm-none')).toHaveTextContent('There is no agent yet.');
    expect(screen.queryByTestId('conn8-perm-always')).toBeNull();
  });
});

describe('an older Host', () => {
  beforeEach(() => { host.agents = null; });

  it('keeps its page: a switch for each bot, the sessions, and the line under the list', async () => {
    const page = await openPage(host, { at: AGENTS_PLACE });
    await waitFor(() => expect(screen.getByTestId('conn8-coverage')).toHaveTextContent('2 bots'));
    expect(screen.queryByTestId('conn8-row-agents')).toBeNull();
    // The place of the list is no page here.
    expect(page.detail()).toHaveAttribute('data-entry', 'notes');
    await page.part('agents');
    expect(page.in('conn8-mcp-coverage').getAllByRole('switch').map(one => one.getAttribute('aria-label'))).toEqual(['Notes · Ada', 'Notes · Ben']);
    expect(screen.getByTestId('conn8-mcp-coverage')).toHaveTextContent('Refactor the store');
    await page.user.click(screen.getByTestId('conn8-optout-ada'));
    await waitFor(() => expect(host.optOuts.ada).toEqual(['notes']));
    expect(saves()).toEqual([]);
    await page.pick('computer-use');
    expect(screen.queryByTestId('conn8-mcp-coverage')).toBeNull();
    // It said once that it has no such list.
    act(() => notifyConnectorsChanged('ada'));
    await focus();
    expect(reads()).toBe(1);
    page.view.unmount();
    await openPage(host);
    expect(reads()).toBe(1);
  });

  it('that is replaced while the page is closed has the list when it opens', async () => {
    const page = await openPage(host);
    await screen.findByTestId('conn8-coverage');
    page.view.unmount();
    host.agents = [...AGENTS];
    act(() => notifyConnectorsChanged(null));
    await openPage(host);
    expect(await screen.findByTestId('conn8-row-agents')).toBeInTheDocument();
  });

  it('that is replaced by a newer one has the list after the reconnect', async () => {
    await openPage(host);
    await screen.findByTestId('conn8-coverage');
    host.agents = [...AGENTS];
    act(() => notifyConnectorsChanged(null));
    expect(await screen.findByTestId('conn8-row-agents')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('conn8-coverage')).toBeNull());
  });
});

describe('what was off for a single bot', () => {
  const cody = bot('cody', 'Cody', { agentId: 'cx', mcpOptOuts: ['notes', 'docs'] });
  const ada = bot('ada', 'Ada', { mcpOptOuts: ['browser', 'browser-use', 'notes', 'nobody'] });

  function Over({ bots, open }: { bots: BotView[] | null; open: () => void }) {
    useBotSwitchNotice(bots, open);
    return null;
  }

  it('is said on the page until somebody has read it', async () => {
    host.agentsWithout = { notes: ['cx'] };
    const page = await openAgents({ bots: [ada, cody, BEN] });
    // Not Cody's Notes: its agent goes without them too. Nor a server that is gone.
    expect((await screen.findByTestId('conn8-old-switches')).textContent).toBe('Switches for single bots don’t count any more'
      + 'Browser Use was off for Ada. Notes was off for Ada. Docs was off for Cody. Now each agent has one switch, for all its bots and sessions.Got it');
    // On a server's page: that one.
    await page.pick('docs');
    await page.part('agents');
    expect(screen.getByTestId('conn8-old-switches')).toHaveTextContent('Docs was off for Cody. Now');
    await page.user.click(screen.getByTestId('conn8-old-done'));
    expect(screen.queryByTestId('conn8-old-switches')).toBeNull();
    await page.user.click(await page.row('agents'));
    expect(screen.getByTestId('conn8-old-switches')).not.toHaveTextContent('Docs');
    await page.user.click(screen.getByTestId('conn8-old-done'));
    // Not again with the next start; and the Host's own list is as it was.
    cleanup();
    __resetAgentPermissionsForTests();
    await openAgents({ bots: [ada, cody] });
    await screen.findByTestId('conn8-perm-notes-cc');
    expect(screen.queryByTestId('conn8-old-switches')).toBeNull();
    expect(asked(host, 'PUT')).toEqual([]);
  });

  it('counts for a bot whose agent is about to change, whatever the next one has', async () => {
    host.agentsWithout = { notes: ['cx'] };
    await openAgents({ bots: [bot('cody', 'Cody', { agentId: 'cx', pendingAgentId: 'cx', mcpOptOuts: ['notes'] })] });
    expect(await screen.findByTestId('conn8-old-switches')).toHaveTextContent('Notes was off for Cody.');
  });

  it('is said once over the app, wherever somebody is', async () => {
    const open = vi.fn();
    const app = (bots: BotView[] | null) => inApp(<Over bots={bots} open={open} />).node;
    const view = render(app(null));
    view.rerender(app([ada, cody]));
    const words = 'Switches for single bots don’t count any more: Servers that were off for Ada and Cody may be on again. Now each agent has one switch, for all its bots and sessions.';
    await waitFor(() => expect(toasts()).toEqual([words]));
    const [note] = getSnapshot().toasts;
    expect(note).toMatchObject({ kind: 'warning', duration: 0, action: { label: 'Open the switches' } });
    // Left open: it comes back with the next start.
    view.unmount();
    __resetFeedback();
    const again = render(app([ada, cody]));
    await waitFor(() => expect(toasts()).toEqual([words]));
    act(() => { getSnapshot().toasts[0]!.action!.run(); });
    expect(open).toHaveBeenCalledTimes(1);
    expect(toasts()).toEqual([]);
    again.unmount();
    const before = reads();
    render(app([ada, cody]));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await act(async () => { await Promise.resolve(); });
    expect(toasts()).toEqual([]);
  });

  it('closing the note is enough; the page still has it', async () => {
    render(inApp(<Over bots={[ada]} open={() => undefined} />).node);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    act(() => { getSnapshot().toasts[0]!.onClose!(); });
    expect(toasts()).toEqual([]);
    await openAgents({ bots: [ada] });
    expect(await screen.findByTestId('conn8-old-switches')).toHaveTextContent('Notes was off for Ada.');
  });

  it('read on the page, it needs no note over it', async () => {
    render(inApp(<Over bots={[ada]} open={() => undefined} />).node);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    await openAgents({ bots: [ada] });
    await screen.findByTestId('conn8-old-switches');
    await waitFor(() => expect(toasts()).toEqual([]));
  });

  it('names no more than three bots there', async () => {
    render(inApp(<Over bots={['A', 'B', 'C', 'D'].map(name => bot(name, name, { mcpOptOuts: ['notes'] }))} open={() => undefined} />).node);
    await waitFor(() => expect(toasts()[0]).toMatch(/off for 4 bots may/));
  });

  it('no bot has such a switch: nothing is asked and nothing is said', async () => {
    render(inApp(<Over bots={[ADA, BEN]} open={() => undefined} />).node);
    await act(async () => { await new Promise(done => setTimeout(done, 20)); });
    expect(host.requests).toEqual([]);
    expect(toasts()).toEqual([]);
  });

  it.each([
    ['an older Host keeps to it', () => { host.agents = null; }],
    ['the agent goes without it too', () => { host.agentsWithout = { browser: ['cc'], notes: ['cc'] }; }],
    ['the Host can’t say', () => { host.fail.set(`GET ${PATH}`, { status: 500, body: { error: 'no' } }); }],
  ])('%s: nothing is said', async (_, change) => {
    change();
    render(inApp(<Over bots={[ada]} open={() => undefined} />).node);
    await waitFor(() => expect(reads()).toBe(1));
    await act(async () => { await new Promise(done => setTimeout(done, 20)); });
    expect(toasts()).toEqual([]);
  });

  it('is on the bot’s settings, with what the bot’s agent has', async () => {
    host.agentsWithout = { browser: ['cc'] };
    host.servers.push(command('old', 'Old', '/opt/tools/old-mcp', { enabled: false }));
    render(inApp(<BotMcpSummary bot={ada} />).node);
    const lines = () => within(screen.getByTestId('gear-mcp-summary')).getAllByRole('listitem').map(line => line.textContent);
    await waitFor(() => expect(lines()).toEqual([
      'Gian Built-in MCPHealthyAlways on', 'Browser UseHealthyOff for Claude Code', 'Computer UseHealthyOn',
      'NotesIt was off for this bot. That doesn’t count any more: now its agent’s switch does.Not checkedOn', 'DocsNot checkedOn', 'OldDisabledDisabled',
    ]));
    cleanup();
    render(inApp(<BotMcpSummary bot={cody} />).node);
    await waitFor(() => expect(lines()[4]).toBe('DocsIt was off for this bot. That doesn’t count any more: every agent has it.Not checkedOn'));
  });
});
