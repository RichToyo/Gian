/**
 * The connector routes of a Host that ends connectors by itself (v0.8.8,
 * `paLifecycleV2`), in memory. connector-ends.test.tsx holds it to what a real
 * one said (bot-work-host.json: `bound_*`, `connectors*`, `over_*`, `again`, `bad_*`).
 */
import { ConnectorsHost, type HostBinding, type HostEvent } from './connectors-host.js';

interface EndingBinding extends HostBinding {
  expires_at?: string | null; max_events?: number | null; accepted_events?: number; revocation_reason?: string; revoked_at?: string;
}
type Reply = ReturnType<ConnectorsHost['respond']>;
const wrong = (status: number, error: string): Reply => ({ status, body: { error: `connector: ${error}` } });

export class EndingHost extends ConnectorsHost {
  /** false: the Host from before, which knows nothing of all this. */
  ends = true;

  constructor(private readonly now: () => number = Date.now) { super(); }

  #find = (id: string) => this.bindings.find(entry => entry.id === id) as EndingBinding | undefined;
  /** As `enrichBinding`. */
  #said({ expires_at = null, max_events = null, accepted_events = 0, ...rest }: EndingBinding) {
    return {
      ...rest, expires_at, max_events, accepted_events,
      remaining_events: max_events === null ? null : Math.max(0, max_events - accepted_events),
      remaining_seconds: expires_at === null ? null : Math.max(0, Math.floor((Date.parse(expires_at) - this.now()) / 1000)),
    };
  }

  /** What the Host does once its time is up, or its last event came. */
  end(id: string, reason: 'ttl_expired' | 'max_events_reached' = 'ttl_expired'): void {
    const binding = this.#find(id)!;
    Object.assign(binding, { revoked_at: new Date(this.now()).toISOString(), revocation_reason: reason });
    this.onChanged(binding.bot_id);
  }

  override event(id: string, event: Partial<HostEvent> & { kind: string }): void {
    const binding = this.#find(id)!;
    if (binding.revoked_at) return;
    if (event.result !== 'refused' && event.result !== 'repeated') binding.accepted_events = (binding.accepted_events ?? 0) + 1;
    super.event(id, event);
    if (binding.max_events && binding.accepted_events === binding.max_events) this.end(id, 'max_events_reached');
  }

  override respond(url: string, init?: RequestInit): Reply {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/capabilities') {
      const reply = super.respond(url, init)!;
      const { features, ...rest } = reply.body as { features: object };
      return { ...reply, body: { ...rest, features: { ...features, ...(this.ends && { paLifecycleV2: true }) } } };
    }
    const [, botId, id, action] = /^\/api\/pa\/bots\/([^/]+)\/connectors(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path) ?? [];
    if (!this.ends || !botId) return super.respond(url, init);
    const over = (this.bindings as EndingBinding[]).filter(entry => entry.revoked_at && !entry.revoked);
    const method = init?.method ?? 'GET';
    const body = (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as Record<string, unknown>;
    const { ttl_seconds: ttl, max_events: max } = body as { ttl_seconds?: number; max_events?: number };
    const refused = id && action !== 'revoke' && over.some(entry => entry.id === id) ? wrong(409, `conflict: connector "${id}" is revoked`)
      : id || method === 'GET' ? null
        : ttl !== undefined && body.expires_at ? wrong(400, 'invalid argument: ttl_seconds and expires_at are mutually exclusive')
          : max !== undefined && (max <= 0 || max > 2_147_483_647) ? wrong(400, 'invalid argument: max_events must be between 1 and 2147483647')
            : ttl !== undefined && (ttl <= 0 || ttl > 315_360_000) ? wrong(400, 'invalid argument: ttl_seconds must be positive and at most ten years') : null;
    if (refused) { this.requests.push({ method, path, body }); return refused; }
    // One that ended takes no name and no place any more.
    const makes = !id && method === 'POST';
    if (makes) for (const entry of over) entry.revoked = true;
    const reply = super.respond(url, init)!;
    if (makes) for (const entry of over) entry.revoked = false;
    const answer = reply.body as { binding?: EndingBinding; bindings?: EndingBinding[]; usage?: { connectors: number } };
    if (makes && answer.binding) {
      const made = this.#find(answer.binding.id)!;
      Object.assign(made, { max_events: max ?? null, expires_at: ttl === undefined ? null : new Date(this.now() + ttl * 1000).toISOString(), accepted_events: 0 });
      return { ...reply, body: { ...answer, binding: this.#said({ ...answer.binding, ...{ max_events: made.max_events, expires_at: made.expires_at } }) } };
    }
    return {
      ...reply, body: {
        ...answer, ...(answer.binding && { binding: this.#said(answer.binding) }), ...(answer.bindings && { bindings: answer.bindings.map(entry => this.#said(entry)) }),
        ...(answer.usage && { usage: { ...answer.usage, connectors: this.bindings.filter(entry => !entry.revoked && !(entry as EndingBinding).revoked_at).length } }),
      },
    };
  }

  /** One with an end, as it stands. */
  ending(botId: string, name: string, extra: Partial<EndingBinding> = {}): EndingBinding { return this.bind(botId, name, extra); }
}
