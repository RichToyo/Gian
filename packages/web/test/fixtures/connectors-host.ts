/**
 * The connector routes of the Go Host, in memory, for tests and the harness
 * page. The answers have the shapes of docs/connectors-custom-api.md; those of a
 * check and a test come from connector-host-answers.json, which the Host's own
 * tests wrote (internal/connector/web_contract_test.go). What it says about the
 * switches of the agents is in agent-permissions-host.json, recorded from the Host.
 */
import answers from './connector-host-answers.json';
import permissions from './agent-permissions-host.json';

export type HostEvent = { time: string; kind: string; result: string; reason?: string; count?: number };
export interface HostBinding {
  id: string; bot_id: string; name: string; description: string; icon?: string; wake: boolean; credential_version: string;
  created_at: string; updated_at: string; lastSeenAt: string | null; lastEventAt: string | null; lastHeartbeatAt: string | null;
  recentEvents: HostEvent[]; send_command?: string; curl_command?: string; revoked?: boolean;
}
export interface HostServer {
  id: string; name: string; description?: string; icon?: string; transport: 'stdio' | 'streamable-http' | 'sse';
  command?: string; args: string[]; url?: string; env_keys: string[]; enabled: boolean;
  cwd?: string; env?: Record<string, string>; secret_env_keys?: string[];
  headers?: Record<string, string>; secret_header_keys?: string[];
}
export type HostAnswer = Record<string, unknown>;
export const HOST_ANSWERS = answers as unknown as Record<string, HostAnswer>;
export const PERMISSION_ANSWERS = permissions as unknown as Record<string, { status: number; type: string; body: HostAnswer }>;

export const TOKEN = 'pa1_test-token-that-opens-nothing-0123456789abcd';
export const iso = (ago: number, from = Date.now()): string => new Date(from - ago).toISOString();

type Reply = { status: number; body: unknown };
const ok = (body: unknown, status = 200): Reply => ({ status, body });
const wrong = (status: number, error: string): Reply => ({ status, body: { error } });
const NO_INSTALL = { state: 'idle', target_version: null, bytes_downloaded: 0, total_bytes: 0, progress_percent: 0, error: null };
/** A binding without its commands: they are in the list of a bot, and beside a new token. */
const bare = ({ revoked: _revoked, send_command: _send, curl_command: _curl, ...binding }: HostBinding) => binding;
const issued = (binding: HostBinding, token: string) => ({
  binding: bare(binding), token, send_command: binding.send_command, curl_command: binding.curl_command, example: '', ingress_url: '',
});

export class ConnectorsHost {
  bindings: HostBinding[] = [];
  servers: HostServer[] = [];
  optOuts: Record<string, string[]> = {};
  /** The agents of a Host with a switch for each agent and server (v0.8.6); null: an older one. */
  agents: Array<{ id: string; name: string }> | null = null;
  /** The agents that go without a server, by the Host's name for it (`browser`). */
  agentsWithout: Record<string, string[]> = {};
  browserUse = { enabled: true, driver: 'agent-browser', driver_note: 'agent-browser 0.31.0', tools: ['browser.open', 'browser.click', 'browser.fill'] };
  computerUse: Record<string, unknown> | null = {
    enabled: false, broker_available: true, status: {
      enabled: false, emergency_stopped: false, platform: 'darwin', permissions: { screen_recording: 'granted', accessibility: true },
      installed: true, binary_path: '/Applications/CuaDriver.app', version: '1.4.0', daemon_running: false, install_url: 'https://example.test',
    },
  };
  /** Gian's own installation of the Computer Use driver, on a Host that has it. `next` is what each look finds. */
  installer: null | { managed: boolean; install: Record<string, unknown>; next: Array<Record<string, unknown>> } = null;
  /** The driver is not there, and Gian can install it. */
  noDriver(install: Record<string, unknown> = {}, next: Array<Record<string, unknown>> = []): void {
    Object.assign(this.computerUse!, { enabled: false });
    Object.assign(this.computerUse!.status as object, { installed: false, binary_path: null, version: null, install_url: 'https://github.com/trycua/cua/releases' });
    this.installer = { managed: false, install: { ...NO_INSTALL, ...install }, next };
  }
  /** It runs commands for agents (`stdioMcpGateway`) and takes their settings. */
  gateway = false;
  /** It takes headers for a server at an address, and has a switch for each agent and each of those (`mcpHttpHeaders`, #258). */
  headers = false;
  /** Agents get the tools of an SSE server, too (`mcpSseServers`). */
  sse = false;
  /** The Keychain: "server name" to value, a header's as "server header:name". No answer has them. */
  keychain = new Map<string, string>();
  /** The folders there are. */
  folders = ['/opt/tools'];
  builtinMethods = ['pa_progress', 'pa_ask', 'pa_send', 'schedule_create', 'memory_read'];
  /** How a check and a test of a server come out, by its ID. */
  checks: Record<string, HostAnswer> = {};
  tests: Record<string, HostAnswer> = {};
  /** What to answer instead, by "METHOD path"; once each. */
  fail = new Map<string, Reply>();
  eventsLastMinute: Record<string, number> = {};
  limits = { connectors: 64, connectors_per_bot: 8, events_per_minute: 12, event_bytes: 16384, data_bytes: 12000 };
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  /** Tells the page, as the Host's socket does. */
  onChanged: (botId: string) => void = () => undefined;
  dir = '/data/gian test';
  #made = 0;

  bind(botId: string, name: string, extra: Partial<HostBinding> = {}): HostBinding {
    const id = `binding-${this.#made += 1}`;
    const binding: HostBinding = {
      id, bot_id: botId, name, description: '', wake: true, credential_version: `${id}-v1`, created_at: iso(86_400_000), updated_at: iso(86_400_000),
      lastSeenAt: null, lastEventAt: null, lastHeartbeatAt: null, recentEvents: [], ...this.#commands(botId, id, `${id}-v1`), ...extra,
    };
    this.bindings.push(binding);
    return binding;
  }

  #commands(botId: string, id: string, version: string) {
    const files = `${this.dir}/bots/${botId}/connectors/${id}`;
    return {
      send_command: `'${files}/send'`,
      curl_command: `curl -sS --fail --noproxy '*' --unix-socket '${this.dir}/run/gian-tool-v1.sock' -H @'${files}/${version}' -H 'Content-Type: application/json' --data-binary @- http://localhost/integrations/pa/events`,
    };
  }

  /** An event came in for a binding. */
  event(id: string, event: Partial<HostEvent> & { kind: string }): void {
    const binding = this.bindings.find(entry => entry.id === id)!;
    const row = { time: new Date().toISOString(), result: binding.wake ? 'ok' : 'listed', ...event };
    if (row.kind === 'heartbeat' && !event.result) row.result = 'ok';
    binding.recentEvents = [row, ...binding.recentEvents];
    if (row.result !== 'refused' && row.result !== 'repeated') {
      binding.lastSeenAt = binding.lastEventAt = row.time;
      if (row.kind === 'heartbeat') binding.lastHeartbeatAt = row.time;
      else this.eventsLastMinute[binding.bot_id] = (this.eventsLastMinute[binding.bot_id] ?? 0) + 1;
    }
    this.onChanged(binding.bot_id);
  }

  respond(url: string, init?: RequestInit): Reply | null {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    if (path === '/api/capabilities') return ok({ version: '0.8.5', features: { agentLaunch: true, themeSkins: true, ...(this.gateway ? { stdioMcpGateway: true } : {}), ...(this.headers ? { mcpHttpHeaders: true } : {}), ...(this.sse ? { mcpSseServers: true } : {}) } });
    if (!/^\/api\/(connectors|browser-use|computer-use|mcp\/agent-permissions)(\/|$)|^\/api\/pa\/bots\/[^/]+\/(connectors|mcp-opt-outs)/.test(path)) return null;
    this.requests.push({ method, path, body });
    const planned = this.fail.get(`${method} ${path}`);
    if (planned) { this.fail.delete(`${method} ${path}`); return planned; }
    return this.#permissions(method, path, body) ?? this.#browser(method, path, body) ?? this.#bot(method, path, body) ?? this.#server(method, path, body) ?? wrong(404, 'not found');
  }

  /** As `handleAgentPermissions` and `handleSetAgentPermission` answer (internal/mcp/agent_permissions_http.go). */
  #permissions(method: string, path: string, body: Record<string, unknown> = {}): Reply | null {
    if (path !== '/api/mcp/agent-permissions') return null;
    if (!this.agents) return { status: 404, body: '404 page not found\n' };
    const sources = [{ id: 'browser', name: 'Browser Use' }, { id: 'computer-use', name: 'Computer Use' },
      ...this.servers.filter(server => this.headers || server.transport === 'stdio').sort((a, b) => (a.id < b.id ? -1 : 1))];
    const without = (source: string) => this.agentsWithout[source] ?? [];
    if (method === 'GET') {
      return ok({
        agents: this.agents.map(({ id, name }) => ({ agent_id: id, name })),
        sources: sources.map(({ id, name }) => ({ source_id: id, name, enabled_by_agent: Object.fromEntries(this.agents!.map(agent => [agent.id, !without(id).includes(agent.id)])) })),
      });
    }
    const { source_id: source, agent_id: agent, enabled, ...more } = body;
    if (typeof source !== 'string' || typeof agent !== 'string' || typeof enabled !== 'boolean' || Object.keys(more).length > 0) return wrong(400, 'expected source_id, agent_id and boolean enabled');
    if (!sources.some(({ id }) => id === source) || !this.agents.some(({ id }) => id === agent)) return wrong(400, 'unknown source_id or agent_id');
    this.agentsWithout[source] = [...without(source).filter(id => id !== agent), ...(enabled ? [] : [agent])];
    return ok({ source_id: source, agent_id: agent, enabled });
  }

  #browser(method: string, path: string, body?: Record<string, unknown>): Reply | null {
    if (path === '/api/connectors/computer-use' || path.startsWith('/api/computer-use')) return this.#computer(method, path);
    if (path !== '/api/browser-use/status') return null;
    if (method === 'PUT') this.browserUse = { ...this.browserUse, enabled: body?.enabled === true };
    return ok(this.browserUse);
  }

  /** As `handleComputerUse` answers (cmd/gian-host/computer_use.go). */
  #computer(method: string, path: string): Reply {
    const { installer } = this;
    if (!this.computerUse) return wrong(503, 'unavailable');
    if (path !== '/api/connectors/computer-use' && !installer) return wrong(404, '404 page not found');
    const status = this.computerUse.status as Record<string, unknown>;
    if (installer && method === 'GET' && installer.next.length > 0) {
      installer.install = { ...installer.install, ...installer.next.shift() };
      if (installer.install.state === 'installed') { installer.managed = true; Object.assign(status, { installed: true, binary_path: '/data/tools/cua-driver/current/CuaDriver.app/Contents/MacOS/cua-driver', version: installer.install.target_version, permissions: { screen_recording: 'denied', accessibility: false } }); }
    }
    if (installer && path === '/api/computer-use/install') {
      if (method === 'POST') installer.install = { ...NO_INSTALL, state: 'downloading' };
      if (method === 'DELETE') {
        if (!installer.managed || !['installed', 'error'].includes(String(installer.install.state))) return { status: 409, body: 'No removable managed Cua Driver installation\n' };
        Object.assign(installer, { managed: false, install: NO_INSTALL });
        Object.assign(this.computerUse, { enabled: false });
        Object.assign(status, { installed: false, enabled: false, binary_path: null, version: null });
      }
    }
    // The Host names the tools once it is on.
    const answer = { ...this.computerUse, status: { ...status, ...(this.computerUse.enabled ? { tools: ['cua_get_window_state', 'cua_check_permissions'] } : {}) }, ...(installer ? { install_supported: true, managed_install: installer.managed, install: installer.install } : {}) };
    return method === 'POST' ? { status: 202, body: answer } : ok(answer);
  }

  #bot(method: string, path: string, body: Record<string, unknown> = {}): Reply | null {
    const [, bot, kind, id, action] = /^\/api\/pa\/bots\/([^/]+)\/(connectors|mcp-opt-outs)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path) ?? [];
    if (!bot) return null;
    const botId = decodeURIComponent(bot);
    if (kind === 'mcp-opt-outs') { this.optOuts[botId] = body.optOuts as string[]; return ok({ botId, mcpOptOuts: body.optOuts }); }
    const active = this.bindings.filter(entry => !entry.revoked);
    const mine = active.filter(entry => entry.bot_id === botId);
    if (!id && method === 'GET') {
      return ok({
        bindings: mine.map(binding => ({ ...bare(binding), send_command: binding.send_command, curl_command: binding.curl_command })), limits: this.limits,
        usage: { connectors: active.length, events_last_minute: this.eventsLastMinute[botId] ?? 0 },
      });
    }
    if (!id) {
      const name = String(body.name ?? '').trim();
      if (!name) return wrong(400, 'invalid argument: connector name must be 1..120 chars');
      if (mine.some(entry => entry.name === name)) return wrong(409, `conflict: connector "${name}" is active for this bot`);
      if (mine.length >= this.limits.connectors_per_bot) return wrong(429, 'too many connectors for this bot');
      const binding = this.bind(botId, name, { wake: body.wake === true, description: String(body.description ?? ''), ...(body.icon ? { icon: String(body.icon) } : {}), created_at: iso(0) });
      this.onChanged(botId);
      return ok(issued(binding, TOKEN), 201);
    }
    const binding = mine.find(entry => entry.id === id);
    if (!binding) return wrong(404, 'connector not found');
    if (action === 'revoke') binding.revoked = true;
    else if (action === 'rotate') Object.assign(binding, { credential_version: `${binding.id}-v2` }, this.#commands(botId, binding.id, `${binding.id}-v2`));
    else Object.assign(binding, body);
    this.onChanged(botId);
    return ok(action === 'revoke' ? { revoked: true } : action === 'rotate' ? issued(binding, `${TOKEN}-2`) : { binding: bare(binding) });
  }

  #server(method: string, path: string, body: Record<string, unknown> = {}): Reply | null {
    const [, id, action] = /^\/api\/connectors(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path) ?? [];
    if (!id) {
      if (method === 'GET') return ok({ connectors: this.servers, builtin: { id: 'gian-builtin', name: 'Gian Built-in MCP', transport: 'stdio', methods: this.builtinMethods } });
      const server = { ...body, id: `server-${this.#made += 1}`, enabled: true, args: body.args ?? [], env_keys: body.env_keys ?? [] } as unknown as HostServer;
      const refused = this.#settings(server, body);
      if (refused) return refused;
      this.servers.push(server);
      return ok(server, 201);
    }
    const server = this.servers.find(entry => entry.id === decodeURIComponent(id));
    if (!server) return wrong(404, 'connector not found');
    if (action) {
      const planned = (action === 'test' ? this.tests : this.checks)[server.id];
      const command = { command: server.command, env: server.env_keys, env_missing: [] };
      const usual = server.transport === 'stdio'
        ? { ...HOST_ANSWERS[action === 'test' ? 'test_command' : 'health_command'], ...command }
        : HOST_ANSWERS[action === 'test' ? 'test_http' : 'health_http'];
      return ok({ ...planned ?? usual, id: server.id, checked_at: new Date().toISOString() });
    }
    if (method === 'DELETE') this.servers = this.servers.filter(entry => entry !== server);
    else {
      const next = { ...server, ...body };
      if (!('secret_header_keys' in body)) delete next.secret_header_keys;
      const refused = this.#settings(next, body);
      if (refused) return refused;
      Object.assign(server, next);
    }
    return ok(server);
  }

  /** What the Host of #258 checks of an address, and where its secrets go
   *  (connector/http_config.go `validateHTTP`, `validateHeaderSecrecy`). */
  #headers(server: HostServer, values: Record<string, string>): Reply | null {
    delete (server as { secret_headers?: unknown }).secret_headers;
    const at = (name: string) => `${server.id} header:${name}`;
    const stored = [...this.keychain.keys()].filter(key => key.startsWith(at(''))).map(key => key.slice(at('').length));
    if (!this.headers) { delete server.headers; delete server.secret_header_keys; return null; }
    const names = server.secret_header_keys ?? [...new Set([...stored, ...Object.keys(values)])].sort();
    const open = server.headers ?? {};
    if (server.transport === 'stdio') {
      if (Object.keys(open).length + names.length + Object.keys(values).length > 0) return wrong(400, 'connector: invalid argument: HTTP headers require HTTP or SSE transport');
    } else {
      const all = [...Object.keys(open), ...names].map(name => name.toLowerCase());
      const managed = /^(host|connection|content-length|transfer-encoding|upgrade|te|trailer|accept|content-type|mcp-session-id|mcp-protocol-version)$/;
      if (new Set(all).size !== all.length || all.length > 128 || all.some(name => !/^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/.test(name) || managed.test(name))
        || Object.keys(open).some(name => /authorization|cookie|token|secret|password|api[-_]?key|credential/i.test(name))
        || names.some(name => !stored.includes(name) && !values[name]) || Object.entries(values).some(([name, value]) => !value || !names.includes(name))) {
        return wrong(400, 'connector: invalid argument: invalid HTTP configuration; credentials require secret_headers');
      }
      const readable = [server.id, server.name, server.description ?? '', server.url ?? '', ...names, ...Object.entries(open).flat()];
      if (names.some(name => readable.some(text => text.includes(values[name] ?? this.keychain.get(at(name))!)))) return wrong(400, 'connector: invalid argument: secret headers cannot be copied into public fields');
    }
    for (const name of stored) if (!names.includes(name)) this.keychain.delete(at(name));
    for (const [name, value] of Object.entries(values)) this.keychain.set(at(name), value);
    if (names.length > 0) server.secret_header_keys = names; else delete server.secret_header_keys;
    if (Object.keys(open).length === 0) delete server.headers;
    return null;
  }

  /** What the Host of #188 checks of a command, and where its secrets go
   *  (connector/stdio_config.go `validateStdio`). An older one keeps what it knows. */
  #settings(server: HostServer, body: Record<string, unknown>): Reply | null {
    const values = (body.secret_env ?? {}) as Record<string, string>;
    delete (server as { secret_env?: unknown }).secret_env;
    const refusedHeaders = this.#headers(server, (body.secret_headers ?? {}) as Record<string, string>);
    if (refusedHeaders) return refusedHeaders;
    if (!this.gateway) {
      delete server.cwd; delete server.env; delete server.secret_env_keys;
      return null;
    }
    const bad = (why: string) => wrong(400, `connector: invalid argument: ${why}`);
    const known = (key: string) => this.keychain.has(`${server.id} ${key}`);
    const { env = {}, cwd = '' } = server;
    const secrets = server.secret_env_keys ?? Object.keys(values);
    if (server.transport !== 'stdio' && (Object.keys(env).length + secrets.length > 0 || cwd)) return bad('stdio fields require stdio transport');
    if (cwd && !this.folders.includes(cwd)) return bad('cwd must be an existing directory');
    if (Object.keys(env).some(key => /(^|_)(token|secret|password)($|_)/i.test(key) || server.env_keys.includes(key))) return bad('invalid or sensitive plain environment entry; use secret_env for secrets');
    if (secrets.some(key => !known(key) && !values[key])) return bad('new secret keys require secret_env values');
    if (Object.keys(values).some(key => !secrets.includes(key))) return bad('invalid or undeclared secret_env value');
    for (const at of [...this.keychain.keys()]) if (at.startsWith(`${server.id} `) && !at.includes(' header:') && !secrets.includes(at.split(' ')[1]!)) this.keychain.delete(at);
    for (const [key, value] of Object.entries(values)) this.keychain.set(`${server.id} ${key}`, value);
    server.secret_env_keys = secrets;
    return null;
  }
}

/** As `fetch`, for a page whose Host has nothing but this. */
export function connectorsFetch(host: ConnectorsHost, rest?: (url: string, init?: RequestInit) => Response | Promise<Response> | null) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reply = host.respond(url, init);
    // Some handlers answer an error in plain words.
    if (typeof reply?.body === 'string') return new Response(reply.body, { status: reply.status });
    if (reply) return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
    return await rest?.(url, init) ?? new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };
}
