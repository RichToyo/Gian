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

/** The lead on the row of a bot or of the workspace's app (live connection errors). */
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

/** Slack doesn't take this token (any more). */
export const isTokenRejected = (code: string | null | undefined): boolean => TOKEN_CODES.has((code ?? '').trim());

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

// ── 0.8.3: request errors and sync errors ───────────────────────────────
//
// Every failed `/api/slack-bridge/*` request is `{ code, error }` with
// 400 `INVALID_ARGUMENT`, 404 `NOT_FOUND`, 409 `BRIDGE_STOPPED`,
// 422 `VERIFICATION_FAILED`, 500 `INTERNAL_ERROR` or 502 `SLACK_API_ERROR`
// (plus a detail `errorCode`). Each maps to one plain sentence here; the
// Host's own text (already scrubbed of tokens) is only added for 400s, where
// it names the field.

/** Where a request was made, for the few sentences that differ. */
export type RequestContext = 'default' | 'apps' | 'appTokens' | 'sync' | 'channel';

/** Slack detail codes (`errorCode`, `syncErrorCode`) → their lead. */
const DETAIL: Record<string, string> = {
  invalid_auth: 'slackBridge.error.detail.invalidAuth',
  auth_failed: 'slackBridge.error.detail.invalidAuth',
  missing_scope: 'slackBridge.error.scope',
  user_not_found: 'slackBridge.error.member',
  channel_not_found: 'slackBridge.error.channel',
  rate_limited: 'slackBridge.error.rateLimited',
  network: 'slackBridge.error.network',
  http_error: 'slackBridge.error.network',
  missing_token: 'slackBridge.error.missingToken',
  slack_error: 'slackBridge.error.detail.slack',
  unknown: 'slackBridge.error.detail.slack',
};

/** The lead for a Slack detail code; unknown codes read as a Slack error. */
export function detailLeadKey(code: string | null | undefined, context: RequestContext = 'default'): string {
  const value = (code ?? '').trim();
  if (context === 'apps' && (value === 'invalid_auth' || value === 'auth_failed')) return 'slackBridge.error.detail.appsAuth';
  return DETAIL[value] ?? 'slackBridge.error.detail.slack';
}

/** The lead for a failed or partial discovery pass (`syncErrorCode`). */
export function syncErrorLeadKey(code: string | null | undefined): string {
  const value = (code ?? '').trim();
  if (value === 'invalid_auth' || value === 'auth_failed') return 'slackBridge.sync.error.auth';
  if (value === 'missing_scope') return 'slackBridge.sync.error.scope';
  if (value === 'channel_not_found') return 'slackBridge.sync.error.channel';
  return DETAIL[value] ?? 'slackBridge.sync.error.generic';
}

/** Why messages never reached Slack (`undeliveredReplies[].reason`). */
const UNDELIVERED: Record<string, string> = {
  channel_archived: 'slackBridge.lost.reason.archived',
  not_allowed: 'slackBridge.lost.reason.notAllowed',
  message_too_long: 'slackBridge.lost.reason.tooLong',
  files: 'slackBridge.lost.reason.files',
  bad_file: 'slackBridge.lost.reason.badFile',
  no_app: 'slackBridge.lost.reason.noApp',
  invalid_auth: 'slackBridge.error.botToken',
  auth_failed: 'slackBridge.error.botToken',
  missing_scope: 'slackBridge.lost.reason.scope',
  rate_limited: 'slackBridge.lost.reason.rateLimited',
  network: 'slackBridge.lost.reason.network',
  http_error: 'slackBridge.lost.reason.network',
};

export function undeliveredReasonKey(reason: string | null | undefined): string {
  const value = (reason ?? '').trim();
  return UNDELIVERED[value] ?? DETAIL[value] ?? 'slackBridge.error.detail.slack';
}

interface RequestFailure {
  status: number;
  code: string;
  error: string;
  errorCode?: string;
}

function asFailure(error: unknown): RequestFailure | null {
  const value = error as Partial<RequestFailure> | null;
  if (!value || typeof value !== 'object' || typeof value.status !== 'number' || typeof value.code !== 'string') return null;
  return { status: value.status, code: value.code, error: typeof value.error === 'string' ? value.error : '', ...(typeof value.errorCode === 'string' ? { errorCode: value.errorCode } : {}) };
}

/** The i18n key(s) a failed request reads as: a lead, plus an optional
 *  follow-up sentence and the Host's text for a 400. */
export function requestErrorKeys(error: unknown, context: RequestContext = 'default'): { lead: string; follow?: string; detail?: string } {
  const failure = asFailure(error);
  if (!failure) return { lead: 'slackBridge.common.unknownError' };
  const code = failure.code.toUpperCase();
  if (failure.status === 0 || code === 'NETWORK') return { lead: 'slackBridge.loadError.network' };
  if (code === 'BRIDGE_STOPPED' || failure.status === 409) return { lead: 'slackBridge.error.request.stopped' };
  if (code === 'NOT_FOUND' || failure.status === 404) return { lead: context === 'channel' ? 'slackBridge.error.request.channelGone' : 'slackBridge.error.request.notFound' };
  if (code === 'VERIFICATION_FAILED' || failure.status === 422) return { lead: 'slackBridge.error.request.verification' };
  if (code === 'SLACK_API_ERROR' || failure.status === 502) {
    const lead = detailLeadKey(failure.errorCode, context);
    // A create or delete that timed out may still have happened in Slack.
    const ambiguous = context === 'apps' && ['network', 'http_error', 'slack_error', 'unknown', ''].includes(failure.errorCode ?? '');
    return ambiguous ? { lead, follow: 'slackBridge.error.request.checkSlack' } : { lead };
  }
  if (code === 'INVALID_ARGUMENT' || failure.status === 400) {
    const text = failure.error.trim();
    if (/configuration token (pair )?required|management/i.test(text)) return { lead: 'slackBridge.error.request.needPair' };
    if (/confirmAppId|deletion requires/i.test(text)) return { lead: 'slackBridge.error.request.confirmMismatch' };
    if (/configuration token pair|supply both/i.test(text)) return { lead: 'slackBridge.error.request.pairInvalid' };
    if (/belongs to another app|membership in the Slack app/i.test(text)) return { lead: 'slackBridge.error.request.otherApp' };
    if (/identity or workspace mismatch/i.test(text)) return { lead: 'slackBridge.error.request.otherWorkspace' };
    if (/matching Keychain binding/i.test(text)) return { lead: 'slackBridge.error.request.noBinding' };
    if (/managed by bot bindings|DM channel/i.test(text)) return { lead: 'slackBridge.error.request.dmChannel' };
    if (/userToken|primaryUserToken|xoxp/i.test(text)) return { lead: 'slackBridge.error.request.ownerToken' };
    return text ? { lead: 'slackBridge.error.request.invalid', detail: text } : { lead: 'slackBridge.error.request.invalid' };
  }
  if (code === 'INTERNAL_ERROR' || failure.status >= 500) return { lead: 'slackBridge.error.request.internal' };
  return failure.error.trim() ? { lead: 'slackBridge.error.request.invalid', detail: failure.error.trim() } : { lead: 'slackBridge.common.unknownError' };
}

/** A failed request as one or two plain sentences (never a request value). */
export function requestErrorText(t: (key: string) => string, error: unknown, context: RequestContext = 'default'): string {
  const keys = requestErrorKeys(error, context);
  const lead = t(keys.lead).replace('{error}', keys.detail ?? '').replace(/:\s*$/, '.').trim();
  return keys.follow ? `${lead} ${t(keys.follow)}` : lead;
}
