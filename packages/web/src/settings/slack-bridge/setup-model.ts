/**
 * What the "Workspace setup" card says (v0.8.6): how each thing the whole
 * workspace needs is, and the card in a word. Pure functions of the Host's
 * status and of what this page has just tried.
 *
 * A Host that keeps Slack and Gian the same sends `primaryManifestAudit`: it
 * names what is missing and what Gian's app lacks in Slack. An older Host
 * doesn't, and there the app is optional.
 */
import type { SlackAppDiff, SlackBridgePrimaryTestResult, SlackBridgeStatus, SlackConfigTokenStatus } from '../../api.js';
import type { StatusState } from '../../ui/index.js';
import { onStored } from '../../other-pages.js';
import { isTokenRejected } from './error-copy.js';
import { managementPair, normalizeState, sharedConfigured } from './status-model.js';

export type SetupToken = 'bot' | 'app' | 'user';
export type SetupThing = SetupToken | 'pair' | 'member';
export const SETUP_THINGS: SetupThing[] = ['bot', 'app', 'user', 'pair', 'member'];
export const SETUP_TOKENS: SetupToken[] = ['bot', 'app', 'user'];

/** `partial`: one half of the pair. `expired`: Gian renews it when it needs it. */
export type ThingState = 'missing' | 'saved' | 'partial' | 'expired' | 'rejected';

/** An app that was updated, and where it is installed again. */
export interface AppUpdate {
  appId: string;
  oauthUrl?: string;
}

export type SetupCheck =
  /** Can't be looked at without the pair, or without knowing which app it is. */
  | { kind: 'blocked'; by: 'pair' | 'app' | 'unreadable' }
  | { kind: 'unchecked'; appId: string }
  | { kind: 'failed'; appId: string; code: string }
  | { kind: 'lacks'; appId: string; diff: SlackAppDiff }
  | { kind: 'waiting'; appId: string; oauthUrl?: string }
  | { kind: 'complete'; appId: string };

export type SetupPhase = 'first' | 'half' | 'unchecked' | 'update' | 'waiting' | 'broken' | 'done' | 'optional';

export interface WorkspaceSetup {
  /** This Host changes channels, people and bots in Slack. */
  manages: boolean;
  phase: SetupPhase;
  things: Record<SetupThing, ThingState>;
  missing: SetupThing[];
  /** Null on an older Host, which can't say. */
  check: SetupCheck | null;
}

/** The names the Host has for them. */
const CREDENTIAL: Record<string, SetupThing> = {
  primaryBotToken: 'bot', primaryAppToken: 'app', primaryUserToken: 'user', configurationToken: 'pair', refreshToken: 'pair',
};

export function workspaceSetup(status: SlackBridgeStatus, { pair = null, test = null, update = null, link = null, now = new Date() }: {
  /** What the Host knows of the pair; null on one without onboarding. */
  pair?: SlackConfigTokenStatus | null;
  /** The last test on this page. */
  test?: SlackBridgePrimaryTestResult | null;
  /** What the page remembers for a Host that doesn't. */
  update?: AppUpdate | null;
  /** The Host's own link, when it has given one. */
  link?: AppUpdate | null;
  now?: Date;
} = {}): WorkspaceSetup {
  const audit = status.primaryManifestAudit;
  const primary = status.primaryApp;
  const lacking = new Set(audit?.missingCredentials.map(name => CREDENTIAL[name]));
  const saved = (thing: SetupToken, flag: boolean): boolean => (audit ? !lacking.has(thing) : flag);
  const token = (thing: SetupToken, flag: boolean, step: 'authTest' | 'socketMode' | 'userAuth', live = false): ThingState => {
    if (!saved(thing, flag)) return 'missing';
    const tried = test?.[step];
    return live || (tried && !tried.ok && !tried.skipped && isTokenRejected(tried.errorCode)) ? 'rejected' : 'saved';
  };
  const both = managementPair(status);
  const things: Record<SetupThing, ThingState> = {
    bot: token('bot', primary.botTokenSet, 'authTest'),
    // The live connection signs in with the app-level token.
    app: token('app', primary.appTokenSet, 'socketMode', normalizeState(primary.connectionState) === 'error' && isTokenRejected(primary.errorCode)),
    user: token('user', !!status.hasUserToken, 'userAuth'),
    pair: both === 'none' ? 'missing' : both === 'partial' ? 'partial'
      : audit && isTokenRejected(audit.errorCode) ? 'rejected'
      : pair && pair.expires_at > 0 && pair.expires_at * 1000 <= now.getTime() ? 'expired' : 'saved',
    member: status.ownerSlackUserId ? 'saved' : 'missing',
  };
  const missing = SETUP_THINGS.filter(thing => things[thing] === 'missing' || things[thing] === 'partial');
  const check = audit ? checkOf(audit, things, update, link) : null;
  return { manages: !!audit, phase: phaseOf(status, things, missing, check), things, missing, check };
}

function checkOf(audit: NonNullable<SlackBridgeStatus['primaryManifestAudit']>, things: Record<SetupThing, ThingState>, update: AppUpdate | null, link: AppUpdate | null): SetupCheck {
  const { appId, diff, errorCode, reinstallPending } = audit;
  // The Host remembers the update until the tokens have what it added. What the
  // app lacks by now comes first. The status has no link, only the app's ID.
  if (appId && reinstallPending && !diff?.needs_update) return { kind: 'waiting', appId, oauthUrl: (link?.appId === appId && link.oauthUrl) || `https://api.slack.com/apps/${appId}/oauth` };
  // One that doesn't calls the app right with the update itself, before anybody
  // has installed it again: there only a check from here ends this.
  if (reinstallPending === undefined && update && (!appId || appId === update.appId)) return { kind: 'waiting', ...update };
  if (!appId) return { kind: 'blocked', by: things.app === 'missing' ? 'app' : 'unreadable' };
  if (diff) return diff.needs_update ? { kind: 'lacks', appId, diff } : { kind: 'complete', appId };
  if (things.pair === 'missing' || things.pair === 'partial') return { kind: 'blocked', by: 'pair' };
  return errorCode ? { kind: 'failed', appId, code: errorCode } : { kind: 'unchecked', appId };
}

/** The tokens that a test found without what the update added; none when
 *  something else is wrong with them. */
export function tokensBehind(test: SlackBridgePrimaryTestResult): SetupToken[] {
  const wrong = ([['bot', test.authTest], ['app', test.socketMode], ['user', test.userAuth]] as const).filter(([, step]) => !step.ok && !step.skipped);
  return wrong.every(([thing, step]) => thing !== 'app' && step.errorCode === 'missing_scope') ? wrong.map(([thing]) => thing) : [];
}

function phaseOf(status: SlackBridgeStatus, things: Record<SetupThing, ThingState>, missing: SetupThing[], check: SetupCheck | null): SetupPhase {
  const failed = sharedConfigured(status.primaryApp) && normalizeState(status.primaryApp.connectionState) === 'error';
  if (failed || Object.values(things).includes('rejected')) return 'broken';
  if (check?.kind === 'waiting') return 'waiting';
  if (check?.kind === 'lacks') return 'update';
  if (missing.length === SETUP_THINGS.length) return 'first';
  if (check) return missing.length > 0 ? 'half' : check.kind === 'complete' ? 'done' : 'unchecked';
  // An older Host: every bot can have its own app and nothing of this.
  if (things.bot === 'missing' && things.app === 'missing' && things.pair !== 'partial') return 'optional';
  return things.bot === 'missing' || things.app === 'missing' || things.pair === 'partial' ? 'half' : 'done';
}

export const PHASE_LOOK: Record<SetupPhase, StatusState> = {
  first: 'off', half: 'setup', unchecked: 'off', update: 'needs', waiting: 'needs', broken: 'failed', done: 'ready', optional: 'off',
};
/** These want somebody, so the part's tab says so, too. */
export const wantsSomebody = (phase: SetupPhase): boolean => phase === 'update' || phase === 'waiting' || phase === 'broken';

// ── An update that isn't finished ────────────────────────────────────────
// Kept over a reload, only for a Host that doesn't say `reinstallPending`: it
// calls the app right as soon as its settings are written, although it has yet
// to be installed again. No secret in it. (.v1 was written for every Host.)
const UPDATE_KEY = 'gian.slack-app-update.v2';
/** Another window has begun or finished one. */
export const onAppUpdate = (then: () => void): (() => void) => onStored(UPDATE_KEY, then);

export function readAppUpdate(): AppUpdate | null {
  try {
    const kept = JSON.parse(localStorage.getItem(UPDATE_KEY) ?? 'null') as Partial<AppUpdate> | null;
    const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
    return kept && typeof kept.appId === 'string' && kept.appId ? { appId: kept.appId, oauthUrl: text(kept.oauthUrl) } : null;
  } catch { return null; }
}

export function keepAppUpdate(update: AppUpdate | null): void {
  try {
    if (update) localStorage.setItem(UPDATE_KEY, JSON.stringify(update)); else localStorage.removeItem(UPDATE_KEY);
  } catch { /* It lasts as long as the page. */ }
}
