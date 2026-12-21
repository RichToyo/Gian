/**
 * The error lead table (slack-bridge.md §3): one plain sentence per stable
 * `errorCode` from the contract (Q-SB4). A row's `error` state comes from
 * its live connection (`apps.connections.open`, the app-level token), so a
 * token code on a row means the app-level token; on a failed check the step
 * says which token it was. Codes the web doesn't know read as unknown.
 */
export type SlackCheckStep = 'authTest' | 'socketMode' | 'dmOpen' | 'userAuth';

const TOKEN_CODES = new Set(['invalid_auth', 'auth_failed']);

const SHARED: Record<string, string> = {
  missing_token: 'slackBridge.error.missingToken',
  missing_scope: 'slackBridge.error.scope',
  user_not_found: 'slackBridge.error.member',
  channel_not_found: 'slackBridge.error.channel',
  rate_limited: 'slackBridge.error.rateLimited',
  network: 'slackBridge.error.network',
  http_error: 'slackBridge.error.network',
};

const TOKEN_BY_STEP: Record<SlackCheckStep, string> = {
  authTest: 'slackBridge.error.botToken',
  socketMode: 'slackBridge.error.appToken',
  userAuth: 'slackBridge.error.userToken',
  // A direct message check signs in with the bot token.
  dmOpen: 'slackBridge.error.botToken',
};

/** The lead on a bot row or the shared app row (live connection errors). */
export function rowErrorLeadKey(code: string | null | undefined): string {
  const value = (code ?? '').trim();
  if (TOKEN_CODES.has(value)) return 'slackBridge.error.appToken';
  // `user_not_found` only comes with `dmOpen` / `dmErrorCode`; on a row it
  // is not a connection cause, so it reads as the generic lead.
  if (value === 'user_not_found') return 'slackBridge.error.generic';
  return SHARED[value] ?? 'slackBridge.error.generic';
}

/** The lead for one failed check (`authTest`, `socketMode`, `dmOpen`, `userAuth`). */
export function stepErrorLeadKey(step: SlackCheckStep, code: string | null | undefined): string {
  const value = (code ?? '').trim();
  if (TOKEN_CODES.has(value)) return TOKEN_BY_STEP[step];
  return SHARED[value] ?? 'slackBridge.error.step';
}

/** Leads about a token offer Replace tokens… ("If you regenerated…"). */
export function isTokenErrorCode(code: string | null | undefined): boolean {
  const value = (code ?? '').trim();
  return TOKEN_CODES.has(value) || value === 'missing_token';
}

/** Which token field a failed verification step marks (§4, 422). */
export function failedFieldForStep(step: SlackCheckStep, code: string | null | undefined): 'botToken' | 'appToken' | 'userToken' | 'member' | null {
  if (step === 'authTest') return 'botToken';
  if (step === 'socketMode') return 'appToken';
  if (step === 'userAuth') return 'userToken';
  if (step === 'dmOpen' && (code ?? '') === 'user_not_found') return 'member';
  return null;
}
