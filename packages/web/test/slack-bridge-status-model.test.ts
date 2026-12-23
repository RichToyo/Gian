/**
 * Settings › Slack Bridge status model (v0.8.2 WS-3d, slack-bridge.md §2–§3,
 * §8): `connectionState` → chip, row detail and the Bridge card summary,
 * table-driven, plus the live event and the relayed channel list.
 */
import { describe, expect, it } from 'vitest';
import type { SlackBridgeBot, SlackBridgeStatus } from '../src/api.js';
import { EN } from '../src/i18n/en.js';
import { seedStatus } from '../harness/acceptance/slack-bridge-seed.js';
import {
  applyStatusEvent,
  botDetail,
  botDetailKind,
  botStateLine,
  bridgeSummary,
  chipFor,
  formatSince,
  maskedDisplay,
  normalizeState,
  relayedMappings,
  secretLineKey,
  sharedTokensLine,
  tokenValid,
} from '../src/settings/slack-bridge/status-model.js';

const t = (key: string) => (EN as Record<string, string>)[key] ?? key;
const NOW = new Date(2026, 11, 20, 15, 0, 0);
const at = (hours: number, minutes: number, dayOffset = 0) => new Date(2026, 11, 20 + dayOffset, hours, minutes).toISOString();

const bot = (patch: Partial<SlackBridgeBot> = {}): SlackBridgeBot => ({
  botId: 'bot-02', displayName: 'Research', handle: 'research', configured: true,
  botTokenSet: true, appTokenSet: true, connectionState: 'connected', connectedAt: at(9, 12), dmChannelId: 'D0EXAMPLE02', ...patch,
});

describe('connectionState → chip', () => {
  it.each([
    ['unconfigured', 'Not set up', 'neutral', false, false, true],
    ['stopped', 'Stopped', 'neutral', true, false, false],
    ['connecting', 'Connecting…', 'accent', false, true, false],
    ['connected', 'Connected', 'success', true, false, false],
    ['error', 'Error', 'danger', true, false, false],
    ['something-new', 'Not set up', 'neutral', false, false, true],
  ] as const)('%s → %s', (state, label, tone, dot, spinner, outline) => {
    const chip = chipFor(state);
    expect(t(chip.labelKey)).toBe(label);
    expect(chip).toMatchObject({ tone, dot, spinner, outline });
  });

  it('reads an unknown or missing state as not set up', () => {
    expect(normalizeState(undefined)).toBe('unconfigured');
    expect(normalizeState('weird')).toBe('unconfigured');
  });
});

describe('connectionState → row detail', () => {
  it.each([
    ['unconfigured', {}, 'U0EXAMPLE01', 'No Slack app yet'],
    ['stopped', {}, 'U0EXAMPLE01', 'The bridge is off'],
    ['connecting', {}, 'U0EXAMPLE01', 'Opening a live connection…'],
    ['error', { errorCode: 'invalid_auth' }, 'U0EXAMPLE01', 'Retrying automatically'],
    ['connected', {}, 'U0EXAMPLE01', 'Direct message ready · since 09:12'],
    ['connected', { connectedAt: undefined }, 'U0EXAMPLE01', 'Direct message ready'],
    ['connected', { dmChannelId: undefined }, '', 'Connected · Add your member ID to get a direct message'],
    ['connected', { dmChannelId: undefined, dmError: 'conversations.open: user_not_found', dmErrorCode: 'user_not_found' }, 'U0EXAMPLE01', 'Connected · Couldn’t open your direct message'],
    ['connected', { dmChannelId: undefined }, 'U0EXAMPLE01', 'Connected · Opening your direct message…'],
  ] as const)('%s %o (owner %s) → %s', (state, patch, owner, detail) => {
    expect(botDetail(t, bot({ connectionState: state, ...patch }), owner, NOW)).toBe(detail);
  });

  it('puts the handle first and a date before the time on another day', () => {
    expect(botStateLine(t, bot(), 'U0EXAMPLE01', NOW)).toBe('@research · Direct message ready · since 09:12');
    expect(formatSince(at(8, 5, -1), NOW)).toMatch(/^Dec 19, 08:05$/);
    expect(formatSince('not a date', NOW)).toBeNull();
    expect(botDetailKind(bot({ dmChannelId: undefined, dmError: 'x' }), '')).toBe('connectedNoDm');
  });

  it('names a bot without a display name by its id', () => {
    expect(botStateLine(t, bot({ displayName: '', handle: undefined, connectionState: 'unconfigured' }), '', NOW)).toBe('No Slack app yet');
  });
});

describe('Bridge card summary', () => {
  const base = seedStatus('connected', NOW);
  const withBots = (states: Array<SlackBridgeBot['connectionState']>, patch: Partial<SlackBridgeStatus> = {}): SlackBridgeStatus => ({
    ...base,
    bots: states.map((state, index) => bot({ botId: `bot-0${index + 1}`, connectionState: state, configured: state !== 'unconfigured' })),
    ...patch,
  });
  it.each([
    ['first run (off, nothing set up)', withBots(['unconfigured', 'unconfigured'], { enabled: false, running: false, primaryApp: seedStatus('setup').primaryApp }), 'off', 'The bridge is off', 'Turn it on when at least one bot is connected.'],
    ['off with bots set up', withBots(['stopped', 'unconfigured'], { enabled: false, running: false }), 'off', 'The bridge is off', 'Bots keep their Slack apps and tokens. Turn the bridge on to reconnect them.'],
    ['running, no bots', withBots([]), 'success', 'The bridge is running', 'No local bots yet · Tokens are encrypted with the macOS Keychain'],
    ['running, 2 of 4', withBots(['connected', 'connected', 'unconfigured', 'unconfigured']), 'success', 'The bridge is running', '2 of 4 bots connected · Tokens are encrypted with the macOS Keychain'],
    ['one error', withBots(['connected', 'error', 'unconfigured', 'unconfigured']), 'danger', 'The bridge is running · 1 bot needs attention', '1 of 4 bots connected · Tokens are encrypted with the macOS Keychain'],
    ['two errors', withBots(['error', 'error']), 'danger', 'The bridge is running · 2 bots need attention', '0 of 2 bots connected · Tokens are encrypted with the macOS Keychain'],
    ['connecting', withBots(['connecting', 'connecting', 'unconfigured', 'unconfigured']), 'accent', 'Starting…', 'Connecting 2 bots · Tokens are encrypted with the macOS Keychain'],
    ['one connecting', withBots(['connecting', 'connected']), 'accent', 'Starting…', 'Connecting 1 bot · Tokens are encrypted with the macOS Keychain'],
    ['one of one connected', withBots(['connected']), 'success', 'The bridge is running', '1 of 1 bot connected · Tokens are encrypted with the macOS Keychain'],
  ] as const)('%s', (_name, status, tone, title, summary) => {
    expect(bridgeSummary(t, status)).toEqual({ tone, title, summary });
  });

  it('counts a shared app error as needing attention, but not a failed direct message', () => {
    const primaryError = { ...base, primaryApp: { ...base.primaryApp, connectionState: 'error' as const } };
    expect(bridgeSummary(t, primaryError).tone).toBe('danger');
    expect(bridgeSummary(t, seedStatus('dm-error', NOW)).tone).toBe('success');
  });

  it.each([
    ['keychain', 'Tokens are encrypted with the macOS Keychain'],
    ['host_file_aead', 'Tokens are encrypted in a file on this Mac (the Keychain was unavailable)'],
    ['vault', 'Tokens are encrypted on this Mac'],
    ['anything-else', 'Tokens are encrypted on this Mac'],
  ])('secret backend %s', (backend, line) => {
    expect(t(secretLineKey(backend))).toBe(line);
  });
});

describe('masked tokens, relayed channels and validation', () => {
  it('draws masked values with dots and lists the shared app tokens', () => {
    expect(maskedDisplay('xoxb-...4444')).toBe('xoxb-••••4444');
    // 0.8.3: the owner token is reported by `hasUserToken`, not by the shared app.
    expect(sharedTokensLine(t, seedStatus('connected').primaryApp)).toBe('Bot token xoxb-•••• · App-level token xapp-••••');
  });

  it('never lists a direct message as a relayed channel', () => {
    const status = seedStatus('connected');
    expect(status.localChannelMappings.some(mapping => mapping.kind === 'dm')).toBe(true);
    expect(relayedMappings(status).map(mapping => mapping.gianConvId)).toEqual(['ch-design-review', 'ch-release-notes']);
    // A bot's conversation counts as a DM even without `kind`.
    const unlabeled = { ...status, localChannelMappings: [{ gianConvId: 'dm-gian-ops', slackChannelId: 'D0EXAMPLE01' }] };
    expect(relayedMappings(unlabeled)).toEqual([]);
  });

  it('checks token prefixes', () => {
    expect(tokenValid('bot', ' xoxb-EXAMPLE ')).toBe(true);
    expect(tokenValid('bot', 'xapp-EXAMPLE')).toBe(false);
    expect(tokenValid('app', 'xapp-')).toBe(false);
    expect(tokenValid('user', 'xoxp-EXAMPLE')).toBe(true);
  });
});

describe('slack_bridge:status events', () => {
  it('applies a bot event to its row at once', () => {
    const status = seedStatus('connected', NOW);
    const next = applyStatusEvent(status, {
      type: 'slack_bridge:status', target: 'bot', botId: 'bot-02', connectionState: 'error',
      lastError: 'apps.connections.open: invalid_auth', errorCode: 'invalid_auth', running: true, enabled: true,
    });
    expect(next.bots[1]).toMatchObject({ connectionState: 'error', errorCode: 'invalid_auth', lastError: 'apps.connections.open: invalid_auth' });
    expect(next.bots[0]).toBe(status.bots[0]);
  });

  it('clears the error when a bot reconnects, and the tokens on an unbind', () => {
    const status = seedStatus('error', NOW);
    const back = applyStatusEvent(status, { type: 'slack_bridge:status', target: 'bot', botId: 'bot-02', connectionState: 'connected', connectedAt: at(10, 0), running: true, enabled: true });
    expect(back.bots[1]).toMatchObject({ connectionState: 'connected', connectedAt: at(10, 0) });
    expect(back.bots[1]!.errorCode).toBeUndefined();
    const gone = applyStatusEvent(status, { type: 'slack_bridge:status', target: 'bot', botId: 'bot-01', connectionState: 'unconfigured', running: true, enabled: true });
    expect(gone.bots[0]).toMatchObject({ configured: false, botTokenSet: false, appTokenSet: false, connectionState: 'unconfigured' });
  });

  it('applies bridge and shared app events', () => {
    const status = seedStatus('connected', NOW);
    const off = applyStatusEvent(status, { type: 'slack_bridge:status', target: 'bridge', running: false, enabled: false });
    expect(off).toMatchObject({ running: false, enabled: false });
    expect(off.bots).toBe(status.bots);
    const primary = applyStatusEvent(status, { type: 'slack_bridge:status', target: 'primary', connectionState: 'connecting', running: true, enabled: true });
    expect(primary.primaryApp.connectionState).toBe('connecting');
  });
});
