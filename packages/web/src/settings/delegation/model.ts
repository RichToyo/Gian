/**
 * How the bots pick an agent (v0.8.8): what one agent's profile holds, how it
 * reads in a line, and what the dialog makes of what was typed. No requests
 * here (profiles.ts) and no React.
 */
import type { OfficialQuotaSnapshot, OfficialQuotaWindow } from '@gian/shared';
import { RoutingRequestError, type RoutingProfile, type RoutingProfileFields } from '../../api.js';
import { thinkingName } from '../../assistants/bot-session-config.js';

type T = (key: string) => string;
export const say = (t: T, key: string, values: Record<string, string | number>): string =>
  Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), t(key));

export const DIFFICULTIES = ['simple', 'standard', 'complex'] as const;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const PACING = ['auto', 'rolling_and_weekly', 'weekly_only', 'monthly_and_short'] as const;
export type Difficulty = typeof DIFFICULTIES[number];

const has = (list: readonly string[], value: unknown): boolean => typeof value === 'string' && list.includes(value);
const isText = (value: unknown): boolean => typeof value === 'string';
const isNumber = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value);

/** Every field there is, and what it may hold. */
const SHAPE: Record<keyof RoutingProfile, (value: unknown) => boolean> = {
  agentId: isText, updatedAt: isText, planLabel: isText, exclusionReason: isText,
  poolWeight: isNumber, lowWaterRatio: isNumber,
  paDelegationEnabled: value => typeof value === 'boolean',
  pacingMode: value => has(PACING, value),
  maxEffort: value => value === '' || has(EFFORTS, value),
  specialties: value => Array.isArray(value) && value.every(isText),
  allowedDifficulties: value => Array.isArray(value) && value.every(one => has(DIFFICULTIES, one)),
};

/** A save replaces the whole profile. One with a field or a choice that this
 *  version doesn't know would lose it, so it isn't saved from here. */
export function isKnownShape(profile: RoutingProfile): boolean {
  const keys = Object.keys(profile);
  return keys.length === Object.keys(SHAPE).length
    && keys.every(key => Object.hasOwn(SHAPE, key) && SHAPE[key as keyof RoutingProfile](profile[key as keyof RoutingProfile]));
}
export class UnknownProfileError extends Error {}

/** What may be sent: all of it but whose it is and when it was saved. */
export function fieldsOf({ agentId: _agent, updatedAt: _at, ...fields }: RoutingProfile): RoutingProfileFields {
  return fields;
}

export const isDefault = (profile: RoutingProfile): boolean => profile.updatedAt === '';

// ── In a line ──

/** The kinds of work it is kept to; none while every kind may come. */
function keptTo(profile: RoutingProfile, t: T): string[] {
  const allowed = DIFFICULTIES.filter(one => profile.allowedDifficulties.includes(one));
  return allowed.length === DIFFICULTIES.length ? [] : allowed.map(one => t(`delegation.difficulty.${one}`));
}
const upTo = (profile: RoutingProfile, t: T): string[] => (profile.maxEffort ? [say(t, 'delegation.upTo', { level: thinkingName(profile.maxEffort) })] : []);

/** Its weight, and the limits that aren't the usual ones. */
export function summaryOf(profile: RoutingProfile, t: T): string[] {
  const kinds = keptTo(profile, t);
  return [say(t, 'delegation.weight', { n: profile.poolWeight }), ...upTo(profile, t), ...(kinds.length > 0 ? [kinds.join(', ')] : [])];
}

/** The same on an agent's own page: "On, weight 4, up to High, only complex work". */
export function sentenceOf(profile: RoutingProfile, t: T): string {
  if (!profile.paDelegationEnabled) return profile.exclusionReason ? say(t, 'delegation.line.offBecause', { why: profile.exclusionReason }) : t('delegation.line.off');
  const lower = (words: string) => words.replace(/^./, letter => letter.toLowerCase());
  const kinds = keptTo(profile, t).map(lower);
  return [
    t('delegation.line.on'), lower(say(t, 'delegation.weight', { n: profile.poolWeight })), ...upTo(profile, t).map(lower),
    ...(kinds.length > 0 ? [say(t, 'delegation.line.only', { kinds: kinds.join(` ${t('conn8.and')} `) })] : []),
  ].join(', ');
}

export interface QuotaLeft { percent: number; window: OfficialQuotaWindow }

/** Paid use beyond the plan. It neither stops an agent nor speaks for one. */
const EXTRA_USAGE = 'extra_usage';

/** The reported window with the least left; null when nothing is reported,
 *  which never means that there is plenty. */
export function tightestQuota(agentId: string, snapshot: OfficialQuotaSnapshot | null, now = Date.now()): QuotaLeft | null {
  let tightest: { left: number; window: OfficialQuotaWindow } | null = null;
  for (const account of snapshot?.accounts ?? []) {
    if (!account.agentIds.includes(agentId) || (account.status !== 'ready' && account.status !== 'stale')) continue;
    for (const window of account.windows) {
      if (window.usedRatio === null || window.id === EXTRA_USAGE || (window.resetAt !== null && window.resetAt <= now)) continue;
      const left = Math.min(1, Math.max(0, 1 - window.usedRatio));
      if (!tightest || left < tightest.left) tightest = { left, window };
    }
  }
  return tightest && { percent: percentOf(tightest.left), window: tightest.window };
}

/** Whole percents, as on the agent's Usage tab. */
export const percentOf = (ratio: number): number => Math.round(ratio * 100);

// ── In the dialog ──

/** As it stands in the fields: numbers are what was typed. */
export interface Draft {
  enabled: boolean;
  reason: string;
  plan: string;
  weight: string;
  pacing: string;
  tags: readonly string[];
  /** In the line for a new one, not yet one of them. */
  typed: string;
  difficulties: readonly string[];
  effort: string;
  /** In percent. */
  lowWater: string;
}
export type DraftField = keyof Draft;
export type DraftErrors = Partial<Record<DraftField, string>>;

export const draftOf = (profile: RoutingProfile): Draft => ({
  enabled: profile.paDelegationEnabled, reason: profile.exclusionReason, plan: profile.planLabel,
  weight: String(profile.poolWeight), pacing: profile.pacingMode, tags: profile.specialties, typed: '',
  difficulties: DIFFICULTIES.filter(one => profile.allowedDifficulties.includes(one)), effort: profile.maxEffort,
  lowWater: String(Number((profile.lowWaterRatio * 100).toFixed(6))),
});

const TAG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_TAGS = 32;
const MAX_BYTES = 512;
const bytes = new TextEncoder();
const tooLong = (text: string): boolean => bytes.encode(text.trim()).length > MAX_BYTES;
const unprintable = (text: string): boolean => /\p{Cc}/u.test(text.trim());
/** "1.5" and "1,5"; NaN for what is no plain number. */
const numberIn = (text: string): number => (/^\d*[.,]?\d+$|^\d+[.,]$/.test(text.trim()) ? Number(text.trim().replace(',', '.')) : NaN);

/** Adds what was typed or pasted ("Go, review"); what is no tag stays in the line. */
export function addTags(tags: readonly string[], typed: string): { tags: string[]; typed: string } {
  const next = [...tags];
  const left: string[] = [];
  for (const word of typed.toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    if (!TAG.test(word) || (!next.includes(word) && next.length >= MAX_TAGS)) left.push(word);
    else if (!next.includes(word)) next.push(word);
  }
  return { tags: next, typed: left.join(' ') };
}
/** What is wrong with the line for a new one, also while somebody types in it. */
export const tagError = (tags: readonly string[], typed: string, t: T): string | undefined => (!typed.trim() ? undefined
  : tags.length >= MAX_TAGS ? t('delegation.error.manyTags') : addTags(tags, typed).typed ? t('delegation.error.tag') : undefined);

/** What changed against the saved profile, or what is wrong with it. Only
 *  fields somebody touched are looked at, so that what is saved meanwhile
 *  somewhere else stays. */
export function changesOf(touched: Partial<Draft>, t: T): { changes: Partial<RoutingProfileFields>; errors: DraftErrors } {
  const changes: Partial<RoutingProfileFields> = {};
  const errors: DraftErrors = {};
  const line = (field: 'reason' | 'plan', text: string | undefined): string | undefined => {
    if (text !== undefined && tooLong(text)) errors[field] = t('delegation.error.long');
    else if (text !== undefined && unprintable(text)) errors[field] = t('delegation.error.unprintable');
    return text?.trim();
  };
  const reason = line('reason', touched.reason);
  const plan = line('plan', touched.plan);
  if (touched.enabled !== undefined) changes.paDelegationEnabled = touched.enabled;
  if (reason !== undefined) changes.exclusionReason = reason;
  if (plan !== undefined) changes.planLabel = plan;
  if (touched.weight !== undefined) {
    changes.poolWeight = numberIn(touched.weight);
    if (!(changes.poolWeight > 0 && changes.poolWeight <= 100)) errors.weight = t('delegation.error.weight');
  }
  if (touched.lowWater !== undefined) {
    changes.lowWaterRatio = Number((numberIn(touched.lowWater) / 100).toFixed(8));
    if (!(changes.lowWaterRatio >= 0 && changes.lowWaterRatio <= 1)) errors.lowWater = t('delegation.error.lowWater');
  }
  if (touched.pacing !== undefined) changes.pacingMode = touched.pacing;
  if (touched.tags !== undefined) {
    // A word that is still in the line is meant too.
    changes.specialties = addTags(touched.tags, touched.typed ?? '').tags;
    const wrong = tagError(touched.tags, touched.typed ?? '', t);
    if (wrong) errors.tags = wrong;
  }
  if (touched.difficulties !== undefined) changes.allowedDifficulties = [...touched.difficulties];
  if (touched.effort !== undefined) changes.maxEffort = touched.effort;
  return { changes, errors };
}

// ── When the Host says no ──

/** Its own words, without what is meant for a log. */
export const hostWords = (said: string): string => said.replace(/^(?:storage: |pa: |invalid argument: |agent not ready: |conflict: )+/, '').replace(/^./, letter => letter.toUpperCase());

const REFUSED: ReadonlyArray<[RegExp, DraftField, string]> = [
  [/poolWeight/, 'weight', 'delegation.error.weight'],
  [/lowWaterRatio/, 'lowWater', 'delegation.error.lowWater'],
  [/at most \d+ tags/, 'tags', 'delegation.error.manyTags'],
  [/tags must match/, 'tags', 'delegation.error.tag'],
  [/pacingMode/, 'pacing', 'delegation.error.choice'],
  [/maxEffort/, 'effort', 'delegation.error.choice'],
  [/difficult/i, 'difficulties', 'delegation.error.choice'],
];

/** A refused value stands at its field. The Host has one sentence for the two
 *  texts, so it goes to the longer one. */
export function refusedField(failure: unknown, draft: Draft, t: T): DraftErrors | null {
  if (!(failure instanceof RoutingRequestError) || failure.status !== 400) return null;
  if (/labels and reasons/.test(failure.said)) return { [draft.reason.length > draft.plan.length ? 'reason' : 'plan']: t('delegation.error.text') };
  const found = REFUSED.find(([words]) => words.test(failure.said));
  return found ? { [found[1]]: t(found[2]) } : null;
}

export const isGone = (failure: unknown): boolean => failure instanceof RoutingRequestError && failure.status === 404;

/** Why something wasn't read or saved. */
export function whyOf(failure: unknown, t: T): string {
  if (failure instanceof UnknownProfileError) return t('delegation.unknownShape');
  if (!(failure instanceof RoutingRequestError)) return failure instanceof Error ? failure.message : String(failure);
  if (failure.status === 0) return t('delegation.error.offline');
  if (failure.status === 404) return t('delegation.error.gone');
  if (failure.status >= 500 || !failure.said) return say(t, 'delegation.error.host', { status: failure.status });
  return hostWords(failure.said);
}
