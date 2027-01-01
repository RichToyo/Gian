/**
 * The Host's routes for a bot's facts, in memory, for tests and the harness
 * page. memory-claims-host.json is what a real Host of v0.8.8 answered, one
 * step after the other; bot-facts.test.tsx asks this one the same and compares.
 */
import type { MemoryClaim } from '../../src/api.js';
import recorded from './memory-claims-host.json';

export interface RecordedStep { method: string; path: string; sent?: Record<string, unknown>; status: number; body: unknown }
export const RECORDED = recorded as unknown as { features: { memoryClaims: boolean }; noBot: { status: number; body: unknown }; steps: RecordedStep[]; older: { claims: { status: number; body: string } } };

type Claim = MemoryClaim & { bot_id: string; created_at: string };
type Reply = { status: number; body: unknown };
const STATUSES = ['active', 'superseded', 'forgotten'];
const KINDS = ['fact', 'preference', 'rule', 'decision', 'status', 'correction'];
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const nine = (at: Date) => at.toISOString().replace('Z', '000000Z');
const readCursor = (cursor: string) => { try { return atob(cursor).split('\n'); } catch { return []; } };
const refused = (status: number, code: string, error: string): Reply => ({ status, body: { code, error } });

export class FactsHost {
  claims: Claim[] = [];
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  /** The next answers to `METHOD` + what follows `/claims`, up to the "?"; once each. */
  instead = new Map<string, Reply | 'offline' | (() => unknown)>();
  #made = 0;
  constructor(readonly bots: readonly string[] = ['b1'], public now = () => new Date()) {}

  /** What was asked with this method. */
  sent(method: string): unknown[] { return this.requests.filter(one => one.method === method).map(one => one.body); }
  add(claim: Partial<Claim> & { content: string }, bot = this.bots[0]!): Claim {
    const at = nine(this.now());
    const made: Claim = {
      id: `c${this.#made += 1}`, bot_id: bot, subject: 'Something', scope: 'global', kind: 'fact', status: 'active', effective_at: at, known_at: at, confidence: 1, created_at: at, updated_at: at, ...claim,
    };
    const before = this.claims.find(one => one.id === made.supersedes_claim_id);
    if (before) Object.assign(before, { status: 'superseded', updated_at: at });
    this.claims.push(made);
    return made;
  }

  answer(method: string, path: string, sent: unknown): Reply | 'offline' | null {
    const [, bot, forget, query] = /^\/api\/pa\/bots\/([^/?]+)\/claims(?:\/([^/?]+)\/forget)?(?:\?(.*))?$/.exec(path) ?? [];
    if (!bot) return null;
    this.requests.push({ method, path, body: sent });
    const key = `${method}${forget ? '/forget' : ''}`;
    const other = this.instead.get(key);
    this.instead.delete(key);
    if (typeof other === 'function') other();
    else if (other) return other;
    if (!this.bots.includes(bot)) return { status: 404, body: { error: 'bot not found' } };
    const mine = this.claims.filter(claim => claim.bot_id === bot);
    if (method === 'GET') return this.#list(mine, new URLSearchParams(query));
    return forget ? this.#forget(mine, decodeURIComponent(forget)) : this.#record(mine, bot, sent as Record<string, string>);
  }

  #list(mine: Claim[], query: URLSearchParams): Reply {
    const limit = Number(query.get('limit') ?? 20), status = query.get('status'), q = query.get('q');
    if (!(limit >= 1 && limit <= 100)) return { status: 400, body: { error: 'limit must be an integer between 1 and 100' } };
    const asked = q === null ? null : words(q);
    // Bound to the question it came with, and to the last fact of its page.
    const question = ['q', 'kind', 'scope', 'subject', 'status', 'include_history'].map(name => query.get(name) ?? '').join('|');
    let place: string[] = [];
    if (query.has('cursor')) {
      const [version, asker, ...rest] = readCursor(query.get('cursor')!);
      if (version !== 'v1') return refused(400, 'invalid_argument', 'invalid cursor');
      if (asker !== question) return refused(400, 'invalid_argument', 'cursor does not match active filters');
      place = rest;
    }
    const matching = mine
      .filter(claim => (status ? claim.status === status : query.get('include_history') === 'true' || claim.status === 'active'))
      .filter(claim => (['kind', 'scope', 'subject'] as const).every(name => !query.get(name) || claim[name] === query.get(name)))
      .filter(claim => !asked || (claim.status !== 'forgotten' && asked.length > 0 && asked.every(word => words(`${claim.subject} ${claim.content}`).includes(word))))
      .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || b.effective_at.localeCompare(a.effective_at) || b.created_at.localeCompare(a.created_at));
    const after = ({ status: now, effective_at: at, created_at: made }: Claim) => STATUSES.indexOf(now) - Number(place[0]) || (place[1]!).localeCompare(at) || (place[2]!).localeCompare(made);
    const rest = place.length > 0 ? matching.filter(claim => after(claim) > 0) : matching;
    const claims = rest.slice(0, limit), last = claims.at(-1);
    return { status: 200, body: {
      claims: claims.map(claim => ({ ...claim })), total: matching.length,
      ...(last && rest.length > limit && { next_cursor: btoa(['v1', question, STATUSES.indexOf(last.status), last.effective_at, last.created_at].join('\n')) }),
    } };
  }

  #record(mine: Claim[], bot: string, sent: Record<string, string>): Reply {
    const subject = (sent.subject ?? '').trim(), content = (sent.content ?? '').trim(), scope = (sent.scope ?? '').trim() || 'global';
    if (!subject || Array.from(subject).length > 256) return refused(400, 'invalid_argument', 'subject must be 1..256 characters');
    if (!content || Array.from(content).length > 8192) return refused(400, 'invalid_argument', 'content must be 1..8192 characters');
    if (!KINDS.includes(sent.kind!)) return refused(400, 'invalid_argument', `kind must be one of ${KINDS.join(', ')}`);
    if (sent.effective_at && Number.isNaN(Date.parse(sent.effective_at))) return refused(400, 'invalid_argument', `timestamp "${sent.effective_at}" must be RFC3339`);
    const { supersedes_claim_id: before } = sent;
    if (before) {
      const old = mine.find(claim => claim.id === before);
      if (!old) return refused(404, 'not_found', `superseded claim "${before}" not found`);
      if (old.status === 'superseded') return refused(409, 'conflict', `claim "${before}" is already superseded`);
      if (old.status === 'forgotten') return refused(409, 'conflict', `cannot supersede forgotten claim "${before}"`);
    }
    const claim = this.add({ ...sent, subject, content, scope, ...(sent.effective_at && { effective_at: nine(new Date(sent.effective_at)) }) }, bot);
    return { status: 201, body: { claim, ...(before && { superseded_claim_id: before }) } };
  }

  #forget(mine: Claim[], id: string): Reply {
    const chain = new Set(mine.some(claim => claim.id === id) ? [id] : []);
    if (chain.size === 0) return refused(404, 'not_found', `claim "${id}" not found`);
    for (let size = 0; size !== chain.size;) {
      size = chain.size;
      for (const claim of mine) {
        const { supersedes_claim_id: before } = claim;
        if (before && (chain.has(claim.id) || chain.has(before))) chain.add(before).add(claim.id);
      }
    }
    const gone = mine.filter(claim => chain.has(claim.id)), at = nine(this.now());
    const all = (name: 'source_path' | 'source_msg_id' | 'source_session_id') => [...new Set(gone.map(claim => claim[name]).filter((one): one is string => !!one))].sort();
    const affected = { source_paths: all('source_path'), source_msg_ids: all('source_msg_id'), source_session_ids: all('source_session_id') };
    // The words go for good (175 A), and everything else that says something of them.
    for (const claim of gone) {
      for (const name of ['source_path', 'source_msg_id', 'source_session_id'] as const) delete claim[name];
      Object.assign(claim, { subject: 'Forgotten', scope: 'global', kind: 'fact', content: '[Forgotten]', confidence: 1, status: 'forgotten', updated_at: at, forgotten_at: claim.forgotten_at ?? at });
    }
    return { status: 200, body: { forgotten_claim_ids: gone.map(claim => claim.id), forgotten_count: gone.length, affected_refs: affected } };
  }
}
