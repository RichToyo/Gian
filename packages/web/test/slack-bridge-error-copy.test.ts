/**
 * Settings › Slack Bridge error copy (v0.8.2 WS-3d, slack-bridge.md §3):
 * each stable `errorCode` → its lead sentence, table-driven, on a row and
 * for each failed check step.
 */
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';
import { failedFieldForStep, isTokenErrorCode, rowErrorLeadKey, stepErrorLeadKey } from '../src/settings/slack-bridge/error-copy.js';

const t = (key: string) => (EN as Record<string, string>)[key] ?? key;

describe('errorCode → lead sentence on a row (live connection)', () => {
  it.each([
    ['invalid_auth', 'Slack rejected the app-level token.'],
    ['auth_failed', 'Slack rejected the app-level token.'],
    ['missing_token', 'A token is missing. Replace tokens to add it.'],
    ['missing_scope', 'The Slack app is missing a permission. Copy the app manifest again and update the app in Slack.'],
    ['channel_not_found', 'Slack can’t find that channel, or the app isn’t in it.'],
    ['rate_limited', 'Slack is limiting requests for a moment.'],
    ['network', 'Gian can’t reach Slack right now.'],
    ['http_error', 'Gian can’t reach Slack right now.'],
    ['user_not_found', 'The live connection to Slack failed.'],
    ['slack_error', 'The live connection to Slack failed.'],
    ['unknown', 'The live connection to Slack failed.'],
    ['a_new_code', 'The live connection to Slack failed.'],
    ['', 'The live connection to Slack failed.'],
  ])('%s', (code, lead) => {
    expect(t(rowErrorLeadKey(code))).toBe(lead);
  });

  it('reads a missing code as unknown', () => {
    expect(t(rowErrorLeadKey(undefined))).toBe('The live connection to Slack failed.');
  });
});

describe('errorCode → lead sentence for a failed check step', () => {
  it.each([
    ['authTest', 'invalid_auth', 'Slack rejected the bot token.'],
    ['socketMode', 'invalid_auth', 'Slack rejected the app-level token.'],
    ['userAuth', 'auth_failed', 'Slack rejected the user token.'],
    ['dmOpen', 'invalid_auth', 'Slack rejected the bot token.'],
    ['dmOpen', 'user_not_found', 'Slack can’t find your member ID. Check it under Workspace setup.'],
    ['socketMode', 'missing_scope', 'The Slack app is missing a permission. Copy the app manifest again and update the app in Slack.'],
    ['authTest', 'rate_limited', 'Slack is limiting requests for a moment.'],
    ['authTest', 'network', 'Gian can’t reach Slack right now.'],
    ['socketMode', 'slack_error', 'Slack returned an error.'],
    ['socketMode', undefined, 'Slack returned an error.'],
  ] as const)('%s %s', (step, code, lead) => {
    expect(t(stepErrorLeadKey(step, code))).toBe(lead);
  });
});

describe('which field a failure points at', () => {
  it.each([
    ['authTest', 'invalid_auth', 'botToken'],
    ['socketMode', 'invalid_auth', 'appToken'],
    ['userAuth', 'invalid_auth', 'userToken'],
    ['dmOpen', 'user_not_found', 'member'],
    ['dmOpen', 'rate_limited', null],
  ] as const)('%s %s → %s', (step, code, field) => {
    expect(failedFieldForStep(step, code)).toBe(field);
  });

  it('offers Replace tokens only for token codes', () => {
    expect(['invalid_auth', 'auth_failed', 'missing_token'].every(isTokenErrorCode)).toBe(true);
    expect(['network', 'rate_limited', 'missing_scope', 'unknown', undefined].some(code => isTokenErrorCode(code))).toBe(false);
  });
});
