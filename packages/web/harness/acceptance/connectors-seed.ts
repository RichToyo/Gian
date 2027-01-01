/**
 * The connectors of the harness page (`&automations=1`): a Host in memory with
 * scripts that send events and MCP servers, one of each kind of health.
 * `&connectors=none` has none, `=empty` one without an event, `=full` a bot and
 * a minute that are nearly full, `=driver-<state>` one that installs the driver
 * of Computer Use and is at that state, `=commands` one that runs commands for
 * the agents, with their folder, variables and secrets. `=agents` is a Host with
 * a switch for each agent (v0.8.6), and with `-off` some servers don't work or are
 * off, `-old` its bots had switches before, `-many` more agents and servers,
 * `-none` no agent, `-failed` can't say it, `-loading` doesn't answer. `=ends` is one
 * that ends connectors by itself (v0.8.8). `window.connectorsHost` is there for scripts:
 * its `event()` reaches the page over the socket, like a real one.
 */
import { ConnectorsHost, HOST_ANSWERS, iso } from '../../test/fixtures/connectors-host.js';
import { EndingHost } from '../../test/fixtures/connector-ends-host.js';

const s = 1000;
const min = 60 * s;

export function seedConnectors(variant: string | null, tell: (frame: unknown) => void): ConnectorsHost {
  const host = variant === 'ends' ? new EndingHost() : new ConnectorsHost();
  const isAgents = /^agents(-|$)/.test(variant ?? '');
  host.dir = '/data/gian';
  host.onChanged = botId => tell({ type: 'connectors:changed', bot_id: botId });
  (window as unknown as { connectorsHost: ConnectorsHost }).connectorsHost = host;
  if (variant === 'none') return host;
  const build = { description: 'Tells when a build is done or fails', icon: 'pulse' };
  if (variant === 'empty') {
    host.bind('inbox', 'Build monitor', build);
    return host;
  }
  const event = (ago: number, kind: string, result = 'ok', extra = {}) => ({ time: iso(ago), kind, result, ...extra });
  host.bind('inbox', 'Build monitor', {
    ...build, lastHeartbeatAt: iso(20 * s), lastEventAt: iso(20 * s), lastSeenAt: iso(20 * s),
    recentEvents: [
      event(20 * s, 'heartbeat'), event(2 * min, 'build.done'), event(6 * min, 'build.failed', 'refused', { reason: 'rate_limited', count: 3 }),
      event(9 * min, 'build.failed'), event(24 * min, 'build.done', 'repeated', { count: 2 }), event(41 * min, 'build.done'),
      event(66 * min, '', 'refused', { reason: 'bad_json', count: 1 }), event(3 * 60 * min, 'build.done', 'failed'), event(27 * 60 * min, 'build.done'),
    ],
  });
  host.bind('review', 'Build monitor', { ...build, wake: false, lastEventAt: iso(2 * min), recentEvents: [event(2 * min, 'build.done', 'listed'), event(41 * min, 'build.done', 'listed')] });
  host.bind('inbox', 'Backup script', { description: 'Says whether last night’s backup worked', icon: 'db' });
  if (host instanceof EndingHost) seedEnds(host);
  const driver = /^driver-(\w+)$/.exec(variant ?? '')?.[1];
  if (driver) {
    const at = { target_version: '0.9.2', total_bytes: 48_200_000 };
    host.noDriver(driver === 'idle' ? {} : driver === 'error' ? { state: 'error', ...at, error: 'Cua Driver SHA-256 mismatch.' } : { state: driver, ...at, bytes_downloaded: 20_300_000, progress_percent: 42 });
    if (driver === 'installed') host.installer!.next.push({ state: 'installed', progress_percent: 100 });
  }
  if (variant === 'full') {
    host.eventsLastMinute.inbox = 12;
    host.eventsLastMinute.review = 9;
    for (let n = 1; n <= 6; n += 1) host.bind('inbox', `Sensor ${n}`, { icon: 'bell' });
  }
  host.servers = [
    { id: 'notes', name: 'Notes search', description: 'Finds things in your notes', icon: 'list', transport: 'stdio', command: '/opt/tools/search-mcp', args: ['--folder', '/data/my notes'], env_keys: ['SEARCH_TOKEN', 'SEARCH_LANGUAGE'], enabled: true },
    { id: 'tracker', name: 'Issue tracker', icon: 'wrench', transport: 'streamable-http', url: 'https://tracker.example.test/mcp', args: [], env_keys: [], enabled: true },
    { id: 'calendar', name: 'Team calendar', description: 'Reads the calendar of the team', icon: 'globe', transport: 'streamable-http', url: 'https://calendar.example.test/mcp', args: [], env_keys: [], enabled: true },
    { id: 'staging', name: 'Staging database', icon: 'db', transport: 'stdio', command: 'db-mcp', args: ['--readonly'], env_keys: [], enabled: false },
  ];
  if (variant === 'commands' || isAgents) {
    host.gateway = true;
    host.folders.push('/data/my notes');
    Object.assign(host.servers[0]!, { cwd: '/data/my notes', env: { SEARCH_LANGUAGE: 'en' }, secret_env_keys: ['SEARCH_TOKEN'], env_keys: ['PROXY_REGION'] });
    host.keychain.set('notes SEARCH_TOKEN', 'kept');
  }
  const launch = { command: '/opt/tools/search-mcp', env: ['SEARCH_TOKEN'], env_missing: variant === 'commands' || isAgents ? [] : ['SEARCH_LANGUAGE'] };
  host.checks = { notes: { ...HOST_ANSWERS.health_command, ...launch, duration_ms: 1 }, tracker: HOST_ANSWERS.health_http_refused! };
  host.tests = {
    notes: { ...HOST_ANSWERS.test_command, ...launch, duration_ms: 212, tools: [{ name: 'search_notes', description: 'Finds notes that contain some words' }, { name: 'read_note', description: 'Reads one note' }] },
    tracker: { ...HOST_ANSWERS.test_http, ...HOST_ANSWERS.health_http_refused, ok: false, tools: [] },
  };
  if (isAgents) seedAgents(host, variant!);
  return host;
}

/** Connectors with an end: far from it, close to it, and past it. */
function seedEnds(host: EndingHost): void {
  const hour = 60 * min;
  const event = (ago: number, kind: string, result = 'ok') => ({ time: iso(ago), kind, result });
  const [inbox] = host.bindings;
  Object.assign(inbox!, { created_at: iso(19 * hour), expires_at: iso(-53 * hour), max_events: 500, accepted_events: 62 });
  const load = { description: 'Watches the test of the new server for a day', icon: 'pulse' };
  host.ending('inbox', 'Load test', {
    ...load, created_at: iso(26 * hour), expires_at: iso(2 * hour), max_events: 40, accepted_events: 31, revoked_at: iso(2 * hour), revocation_reason: 'ttl_expired',
    lastEventAt: iso(3 * hour), recentEvents: [event(3 * hour, 'load.high'), event(5 * hour, 'load.normal'), event(9 * hour, 'load.high')],
  });
  host.ending('review', 'Load test', { ...load, created_at: iso(26 * hour), max_events: 40, accepted_events: 40, revoked_at: iso(4 * hour), revocation_reason: 'max_events_reached', lastEventAt: iso(4 * hour), recentEvents: [event(4 * hour, 'load.high')] });
  host.ending('inbox', 'Release', { description: 'Says when the release is out, once', icon: 'bell', max_events: 1, accepted_events: 1, revoked_at: iso(40 * min), revocation_reason: 'max_events_reached', lastEventAt: iso(40 * min), recentEvents: [event(40 * min, 'release.out')] });
}

/** Its agents are those of `&agents=seed`, and its bots run on two of them. */
function seedAgents(host: ConnectorsHost, variant: string): void {
  host.agents = [{ id: 'ag-claude', name: 'Claude Code' }, { id: 'ag-codex', name: 'Codex (work)' }, { id: 'ag-antigravity', name: 'Antigravity' }];
  host.agentsWithout = { 'computer-use': ['ag-codex'], notes: ['ag-antigravity'] };
  Object.assign(host.computerUse!, { enabled: true });
  Object.assign(host.computerUse!.status as object, { enabled: true, daemon_running: true });
  if (variant === 'agents-off') {
    Object.assign(host.computerUse!, { enabled: false });
    host.browserUse = { ...host.browserUse, driver: 'unavailable', driver_note: 'Desktop Browser broker is unavailable' };
    host.checks.notes = { ...HOST_ANSWERS.health_command_missing, command: '/opt/tools/search-mcp', env: [], env_missing: [] };
  }
  if (variant === 'agents-old') host.agentsWithout = {};
  if (variant === 'agents-none') host.agents = [];
  if (variant === 'agents-many') {
    host.agents.push({ id: 'ag-kimi', name: 'Kimi Code' }, { id: 'ag-grok', name: 'Grok Build' }, { id: 'ag-research', name: 'Claude Code for long research' });
    for (const [id, name, icon] of [['mail', 'Mail', 'mail'], ['charts', 'Charts and reports', 'pulse'], ['tickets', 'Support tickets', 'chat'], ['deploy', 'Deployments', 'terminal']] as const) {
      host.servers.push({ id, name, icon, transport: 'stdio', command: `/opt/tools/${id}-mcp`, args: [], env_keys: [], enabled: true });
    }
  }
}
