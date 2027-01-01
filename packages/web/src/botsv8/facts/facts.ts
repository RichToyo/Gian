/**
 * A bot's facts (v0.8.8): single, dated statements it keeps beside its memory
 * files. The Host calls them claims (docs/releases/0.8.8/memory-claims-contract.md).
 * A correction is a new fact in the place of the old one, so one that was
 * corrected twice is a chain of three, and forgetting takes the whole chain:
 * the Host erases the words of all three for good, and the sources too (175 A).
 */
import { loadMemoryClaims, MemoryClaimError, type MemoryClaim, type MemoryClaimInput, type MemoryClaimQuery, type MemoryClaimStatus } from '../../api.js';
import { hostTime } from '../../utils/host-time.js';

export type Fact = MemoryClaim;
type Say = (key: string) => string;

/** The kinds the Host takes, in its order. */
export const KINDS = ['fact', 'preference', 'rule', 'decision', 'status', 'correction'] as const;
/** What "History" shows after the facts that count. Of a forgotten one only its day is left; the rest the Host fills with words of its own. */
export const HISTORY = ['superseded', 'forgotten'] as const satisfies readonly MemoryClaimStatus[];
/** For all of the bot's work: what an empty scope becomes. */
export const EVERYWHERE = 'global';

/** A kind of a newer Host is called what it calls it. */
export const kindWord = (kind: string, t: Say): string => ((KINDS as readonly string[]).includes(kind) ? t(`bots8.facts.kind.${kind}`) : kind);

/** "Everywhere", "Project demo-app"; anything else as it is. */
export function scopeWord(scope: string, t: Say): string {
  if (scope === EVERYWHERE) return t('bots8.facts.everywhere');
  const [, of, name] = /^(project|channel|person):\s*(\S.*)$/s.exec(scope) ?? [];
  return name ? t(`bots8.facts.scope.${of}`).replace('{name}', () => name) : scope;
}

/** "Dec 30", and with its year when that isn't this one; empty without a day. */
export function dayWord(at: string | undefined, now = new Date()): string {
  const time = hostTime(at);
  if (!time) return '';
  const day = new Date(time);
  return day.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(day.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

/** The day as a date field has it, on this computer's clock. */
export function dayField(at: string): string {
  const time = hostTime(at);
  if (!time) return '';
  const day = new Date(time);
  return `${String(day.getFullYear()).padStart(4, '0')}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
}

/** Words cut to a length, without half a character at the end. */
export function cut(words: string, most: number): string {
  const all = Array.from(words.slice(0, most * 2 + 2));
  return all.length > most ? `${all.slice(0, most).join('').trimEnd()}…` : words;
}

// ── What is typed ────────────────────────────────────────────────────────

export interface FactDraft { content: string; subject: string; kind: string; scope: string; /** Of a date field; empty: now. */ since: string }
export type FactField = 'content' | 'subject' | 'scope' | 'since';
/** In characters, as the Host counts them. */
export const LONGEST = { content: 8192, subject: 256, scope: 256 } as const;

export const draftOf = (fact: Fact | null): FactDraft => (fact
  ? { content: fact.content, subject: fact.subject, kind: fact.kind, scope: fact.scope === EVERYWHERE ? '' : fact.scope, since: dayField(fact.effective_at) }
  : { content: '', subject: '', kind: 'fact', scope: '', since: '' });

export function draftProblem(draft: FactDraft, t: Say): { field: FactField; text: string } | null {
  for (const field of ['content', 'subject', 'scope'] as const) {
    const words = draft[field].trim();
    if (!words && field !== 'scope') return { field, text: t(`bots8.facts.missing.${field}`) };
    if (Array.from(words).length > LONGEST[field]) return { field, text: t('bots8.facts.tooLong').replace('{n}', String(LONGEST[field])) };
  }
  if (draft.since && Number.isNaN(new Date(`${draft.since}T00:00:00`).getTime())) return { field: 'since', text: t('bots8.facts.noDay') };
  return null;
}

/** What a save sends. A day that nobody touched keeps its exact time. */
export function saved(draft: FactDraft, before: Fact | null, target: Fact | null): MemoryClaimInput {
  const { since } = draft, scope = draft.scope.trim();
  const at = before && since === dayField(before.effective_at) ? before.effective_at : since ? new Date(`${since}T00:00:00`).toISOString() : undefined;
  return {
    subject: draft.subject.trim(), scope: !scope || scope.toLowerCase() === 'everywhere' ? EVERYWHERE : scope, kind: draft.kind, content: draft.content.trim(),
    ...(at && { effective_at: at }), ...(target && { supersedes_claim_id: target.id }),
  };
}

// ── Page after page ──────────────────────────────────────────────────────

export interface FactList {
  facts: Fact[];
  /** Of all that match, not only of these. */
  total: number;
  /** So many pages of it were read; `more`: there is another one. */
  pages: number;
  more: boolean;
}

/**
 * The first pages of an answer as one list, without a number all of them. A
 * change between two pages moves the others (in a search every rank): a fact
 * counts once, and when the numbers don't fit it is all read once more. So it is
 * when the Host no longer knows the place where the next page starts.
 */
export async function readFacts(botId: string, query: Omit<MemoryClaimQuery, 'cursor'>, most = Infinity, signal?: AbortSignal): Promise<FactList> {
  for (let last = false; ; last = true) {
    const facts = new Map<string, Fact>();
    let cursor: string | undefined, total = 0, pages = 0, still = true;
    try {
      do {
        const page = await loadMemoryClaims(botId, { ...query, ...(cursor && { cursor }) }, signal);
        for (const fact of page.claims) facts.set(fact.id, fact);
        still &&= pages === 0 || page.total === total;
        ({ total, next_cursor: cursor } = page);
        pages += 1;
      } while (cursor && pages < most);
    } catch (failure) {
      if (last || !cursor || !(failure instanceof MemoryClaimError) || failure.status !== 400) throw failure;
      continue;
    }
    if (last || (still && (cursor || facts.size === total))) return { facts: [...facts.values()], total, pages, more: cursor !== undefined };
  }
}

// ── What became of a fact, and its earlier versions ──────────────────────

/** Where a fact stands now. The Host can't be asked for one by its ID, so it
 *  is looked for among those about the same thing. */
export type Whereabouts = { now: 'active' } | { now: 'replaced'; /** Its newest version; null: it was changed again while it was looked for. */ by: Fact | null } | { now: 'forgotten' };

/** All that count, and all that were replaced. */
const bothKinds = async (botId: string, only: Partial<MemoryClaimQuery> = {}) => {
  const [active, replaced] = await Promise.all((['active', 'superseded'] as const).map(status => readFacts(botId, { ...only, status })));
  return { active: active!.facts, replaced: replaced!.facts };
};

export async function whereabouts(botId: string, fact: Fact): Promise<Whereabouts> {
  const same = await bothKinds(botId, { subject: fact.subject, scope: fact.scope });
  if (same.active.some(item => item.id === fact.id)) return { now: 'active' };
  if (!same.replaced.some(item => item.id === fact.id)) return { now: 'forgotten' };
  // A newer version can be about something else.
  const { active, replaced } = await bothKinds(botId);
  const next = new Map([...replaced, ...active].map(item => [item.supersedes_claim_id, item]));
  const seen = new Set<string>();
  let at: Fact | undefined = fact;
  while (at && !seen.has(at.id)) {
    seen.add(at.id);
    at = next.get(at.id);
    if (at?.status === 'active') return { now: 'replaced', by: at };
  }
  return { now: 'replaced', by: null };
}

/** The versions before it, the newest first. */
export async function earlierVersions(botId: string, fact: Fact): Promise<Fact[]> {
  const earlier: Fact[] = [];
  let id = fact.supersedes_claim_id;
  // Most are about the same thing; only else all of them are read.
  for (const only of [{ subject: fact.subject, scope: fact.scope }, {}]) {
    if (!id) break;
    const known = new Map((await readFacts(botId, { ...only, status: 'superseded' })).facts.map(item => [item.id, item]));
    for (let item = known.get(id); item; item = id ? known.get(id) : undefined) {
      known.delete(item.id);
      earlier.push(item);
      id = item.supersedes_claim_id;
    }
  }
  return earlier;
}

// ── Where it comes from ──────────────────────────────────────────────────

/** The bot's memory file a path means; null when there is none (any more). A
 *  bot writes it down in its own way: "./notes/a.md", "memory/notes/a.md", the
 *  whole path, with a line or a heading after it. */
export function fileOf(path: string, files: readonly string[]): string | null {
  const plain = path.replace(/^file:\/\//, '').replace(/^\.\//, '');
  const short = [plain, plain.replace(/#.*$/s, ''), plain.replace(/(:\d+)+$/, '')];
  return [...short, ...short.map(one => one.replace(/^(.*\/)?memory\//s, ''))].find(one => files.includes(one)) ?? null;
}

/** An ID as the app knows it: a bot reads it with a word before it. */
export const messageIdOf = (id: string): string => id.replace(/^(msg|root):/, '');

// ── What can go wrong ────────────────────────────────────────────────────

/** Never the Host's words about a fact: they can have an ID in them. */
export function failureWord(failure: unknown, t: Say): string {
  if (!(failure instanceof MemoryClaimError)) return failure instanceof Error ? failure.message : String(failure);
  if (failure.status === 0) return t('bots8.facts.failed.offline');
  if (failure.status === 404) return t('bots8.facts.failed.gone');
  return failure.status === 400 && failure.said ? t('bots8.facts.failed.refused').replace('{why}', () => failure.said) : t('bots8.facts.failed.other').replace('{status}', String(failure.status));
}
