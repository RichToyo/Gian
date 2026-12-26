/**
 * The connector routes of the Go Host, in memory, for tests and the harness
 * page. The answers have the shapes of docs/connectors-custom-api.md; those of a
 * check and a test come from connector-host-answers.json, which the Host's own
 * tests wrote (internal/connector/web_contract_test.go).
 */
import answers from './connector-host-answers.json';

export type HostEvent = { time: string; kind: string; result: string; reason?: string; count?: number };
export interface HostBinding {
  id: string; bot_id: string; name: string; description: string; icon?: string; wake: boolean; credential_version: string;
  created_at: string; updated_at: string; lastSeenAt: string | null; lastEventAt: string | null; lastHeartbeatAt: string | null;
  recentEvents: HostEvent[]; send_command?: string; curl_command?: string; revoked?: boolean;
}
export interface HostServer {
  id: string; name: string; description?: string; icon?: string; transport: 'stdio' | 'streamable-http' | 'sse';
  command?: string; args: string[]; url?: string; env_keys: string[]; enabled: boolean;
}
export type HostAnswer = Record<string, unknown>;
export const HOST_ANSWERS = answers as unknown as Record<string, HostAnswer>;

export const TOKEN = 'pa1_test-token-that-opens-nothing-0123456789abcd';
export const iso = (ago: number, from = Date.now()): string => new Date(from - ago).toISOString();

type Reply = { status: number; body: unknown };
const ok = (body: unknown, status = 200): Reply => ({ status, body });
const wrong = (status: number, error: string): Reply => ({ status, body: { error } });
/** A binding without its commands: they are in the list of a bot, and beside a new token. */
const bare = ({ revoked: _revoked, send_command: _send, curl_command: _curl, ...binding }: HostBinding) => binding;
const issued = (binding: HostBinding, token: string) => ({
  binding: bare(binding), token, send_command: binding.send_command, curl_command: binding.curl_command, example: '', ingress_url: '',
});

export class ConnectorsHost {
  bindings: HostBinding[] = [];
  servers: HostServer[] = [];
  optOuts: Record<string, string[]> = {};
  browserUse = { enabled: true, driver: 'agent-browser', driver_note: 'agent-browser 0.31.0', tools: ['browser.open', 'browser.click', 'browser.fill'] };
  computerUse: Record<string, unknown> | null = {
    enabled: false, broker_available: true, status: {
      enabled: false, emergency_stopped: false, platform: 'darwin', permissions: { screen_recording: 'granted', accessibility: true },
      installed: true, binary_path: '/Applications/CuaDriver.app', version: '1.4.0', daemon_running: false, tools: ['click', 'type'], install_url: 'https://example.test',
    },
  };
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
    if (!/^\/api\/(connectors|browser-use)(\/|$)|^\/api\/pa\/bots\/[^/]+\/(connectors|mcp-opt-outs)/.test(path)) return null;
    this.requests.push({ method, path, body });
    const planned = this.fail.get(`${method} ${path}`);
    if (planned) { this.fail.delete(`${method} ${path}`); return planned; }
    return this.#browser(method, path, body) ?? this.#bot(method, path, body) ?? this.#server(method, path, body) ?? wrong(404, 'not found');
  }

  #browser(method: string, path: string, body?: Record<string, unknown>): Reply | null {
    if (path === '/api/connectors/computer-use') return this.computerUse ? ok(this.computerUse) : wrong(503, 'unavailable');
    if (path !== '/api/browser-use/status') return null;
    if (method === 'PUT') this.browserUse = { ...this.browserUse, enabled: body?.enabled === true };
    return ok(this.browserUse);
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
    else Object.assign(server, body);
    return ok(server);
  }
}

/** As `fetch`, for a page whose Host has nothing but this. */
export function connectorsFetch(host: ConnectorsHost, rest?: (url: string, init?: RequestInit) => Response | Promise<Response> | null) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reply = host.respond(url, init);
    if (reply) return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
    return await rest?.(url, init) ?? new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };
}
