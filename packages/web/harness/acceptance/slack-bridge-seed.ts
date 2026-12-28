/**
 * `&slack=<scenario>` (0.8.2 WS-3d): a fixture adapter for the Local
 * Slack Bridge routes (`/api/capabilities` and `/api/slack-bridge/*`, the
 * contract @ 51493dc6), so Settings › Slack Bridge can be shot and tested
 * before the backend branch reaches main. It is stateful: writes change what
 * the next status read returns, as the Host does.
 *
 * Sample data follows mockups/slack-bridge.html: the "Acme Workspace" team,
 * bots Gian Ops, Research, Release Captain and Scribe, channels
 * #design-review and #release-notes (relayed) and #standup. Every id and
 * token here is an obvious fake (U0EXAMPLE01, C0EXAMPLE01, `xoxb-...`).
 *
 * Scenarios: setup, empty, connected (default), connecting, error, stopped,
 * dm-error, unavailable-unsupported, unavailable-im, capabilities-404,
 * load-error. `&slackhang=bind|config|test` leaves that write unanswered
 * (the checking and saving states). `&slackbind=fail` makes Connect's
 * verification fail (422).
 *
 * 0.8.3 WS-4 (docs/releases/0.8.3/slack-bridge-contract.md @ c273598e) adds
 * the discovery, owner token and app management routes (`POST /sync`,
 * `DELETE /channels/{id}`, `PUT /config` `userToken`, `PUT /apps/tokens`,
 * `POST /apps/create|update|delete`) and these scenarios:
 * - `no-capability`  `features.slackBridge: false` (the page is hidden)
 * - `discovery`      running, three discovered channels, owner token and the
 *                    app management pair saved, last synced 09:40
 * - `syncing`        the same while a discovery pass runs (it never ends)
 * - `sync-error`     the last pass failed with `missing_scope`
 * - `apps`           the pair saved and two bots without an app (Create
 *                    Slack app), the shared app off
 * `&slackhang=sync|apps` leaves that write unanswered. Every value is
 * fictional (A0EXAMPLE…, C0EXAMPLE…, `xoxe-...`); links point at
 * api.slack.com paths built from the fake app ID.
 *
 * 0.8.5: `&slackonboarding=1` is a Host that helps to connect a bot
 * (`/config-token*`, `/apps/audit`, `/onboarding/*`); `=offline` is the same
 * one whose live connections don't open, `=lacks` one whose bots' apps lack
 * something. Without it these routes aren't there, as on an older Host.
 */
import type {
  SlackAppDiff,
  SlackBridgeBot,
  SlackBridgeChannelMapping,
  SlackBridgeLocalChannel,
  SlackBridgePrimaryApp,
  SlackBridgePrimaryTestResult,
  SlackBridgeStatus,
  SlackBridgeVerification,
  SlackConfigTokenStatus,
} from '../../src/api.js';

export type SlackScenario =
  | 'setup' | 'empty' | 'connected' | 'connecting' | 'error' | 'stopped' | 'dm-error'
  | 'unavailable-unsupported' | 'unavailable-im' | 'capabilities-404' | 'load-error'
  | 'no-capability' | 'discovery' | 'syncing' | 'sync-error' | 'apps';

export interface SlackFakeHostOptions {
  scenario?: string | null;
  /** A write that never answers. */
  hang?: string | null;
  /** `fail`: Connect and Replace answer 422 (the live connection step). */
  bind?: string | null;
  /** A Host with onboarding; `offline` and `lacks` as above. */
  onboarding?: string | null;
  /** The clock for `connectedAt` (09:12 local on this day). */
  now?: Date;
}

export interface SlackFakeRequest {
  method: string;
  path: string;
  /** What stands after the `?`, when something does. */
  query?: string;
  body: unknown;
  /** The JS stack of the caller, when the harness asks for it. */
  stack?: string;
}

export interface SlackFakeAnswer {
  status: number;
  body: unknown;
}

export const TEAM = 'Acme Workspace';
export const OWNER = 'U0EXAMPLE01';

const LOCAL_CHANNELS: SlackBridgeLocalChannel[] = [
  { gianConvId: 'ch-design-review', name: 'design-review', kind: 'channel' },
  { gianConvId: 'ch-release-notes', name: 'release-notes', kind: 'channel' },
  { gianConvId: 'ch-standup', name: 'standup', kind: 'channel' },
  { gianConvId: 'ch-launch-plan', name: 'launch-plan', kind: 'channel' },
];

const BOTS: Array<Pick<SlackBridgeBot, 'botId' | 'displayName' | 'handle' | 'gianConvId'>> = [
  { botId: 'bot-01', displayName: 'Gian Ops', handle: 'gian-ops', gianConvId: 'dm-gian-ops' },
  { botId: 'bot-02', displayName: 'Research', handle: 'research', gianConvId: 'dm-research' },
  { botId: 'bot-03', displayName: 'Release Captain', handle: 'release-captain', gianConvId: 'dm-release-captain' },
  { botId: 'bot-04', displayName: 'Scribe', handle: 'scribe', gianConvId: 'dm-scribe' },
];

const PREFIX = { bot: 'xoxb-', app: 'xapp-', user: 'xoxp-' } as const;

/** The Host masks a token as its prefix and last four characters; the seed
 *  uses the prefix only, as the mockup draws it. */
function mask(kind: keyof typeof PREFIX, token: string | null): string {
  return token === null ? `${PREFIX[kind]}...` : `${PREFIX[kind]}...${token.slice(-4)}`;
}

function unconfigured(base: (typeof BOTS)[number]): SlackBridgeBot {
  return { ...base, configured: false, botTokenSet: false, appTokenSet: false, connectionState: 'unconfigured' };
}

function boundBot(base: (typeof BOTS)[number], state: SlackBridgeBot['connectionState'], connectedAt: string, extra: Partial<SlackBridgeBot> = {}): SlackBridgeBot {
  const index = BOTS.indexOf(base) + 1;
  return {
    ...base,
    configured: true,
    slackAppId: `A0EXAMPLE0${index}`,
    slackBotUserId: `U0EXAMPLEB${index}`,
    botTokenSet: true,
    botTokenMasked: mask('bot', null),
    appTokenSet: true,
    appTokenMasked: mask('app', null),
    connectionState: state,
    ...(state === 'connected' ? { connectedAt, dmChannelId: `D0EXAMPLE0${index}` } : {}),
    ...extra,
  };
}

function primaryOff(): SlackBridgePrimaryApp {
  return { configured: false, botTokenSet: false, appTokenSet: false, connectionState: 'unconfigured' };
}

function primaryOn(state: SlackBridgePrimaryApp['connectionState'], connectedAt: string): SlackBridgePrimaryApp {
  return {
    configured: true,
    botTokenSet: true, botTokenMasked: mask('bot', null),
    appTokenSet: true, appTokenMasked: mask('app', null),
    connectionState: state,
    ...(state === 'connected' ? { connectedAt } : {}),
  };
}

/** The seeded status of a scenario. */
export function seedStatus(scenario: string, now: Date = new Date()): SlackBridgeStatus {
  const at = new Date(now);
  at.setHours(9, 12, 0, 0);
  const connectedAt = at.toISOString();
  const [ops, research, release, scribe] = BOTS as [typeof BOTS[0], typeof BOTS[0], typeof BOTS[0], typeof BOTS[0]];
  const relayed: SlackBridgeChannelMapping[] = [
    { gianConvId: 'ch-design-review', slackChannelId: 'C0EXAMPLE01', name: 'design-review', kind: 'channel' },
    { gianConvId: 'ch-release-notes', slackChannelId: 'C0EXAMPLE02', name: 'release-notes', kind: 'channel' },
  ];
  // The bots' direct messages are mappings too; the page never lists them.
  const dms: SlackBridgeChannelMapping[] = [
    { gianConvId: 'dm-gian-ops', slackChannelId: 'D0EXAMPLE01', name: 'Gian Ops', kind: 'dm' },
    { gianConvId: 'dm-research', slackChannelId: 'D0EXAMPLE02', name: 'Research', kind: 'dm' },
  ];
  const synced = new Date(now);
  synced.setHours(9, 40, 0, 0);
  const lastSyncAt = synced.toISOString();
  const base: SlackBridgeStatus = {
    enabled: true,
    running: true,
    ownerSlackUserId: OWNER,
    thinkingEmoji: 'eyes',
    doneEmoji: 'white_check_mark',
    autoChannels: false,
    secretBackend: 'keychain',
    syncing: false,
    lastSyncAt,
    hasUserToken: false,
    hasConfigurationToken: false,
    hasRefreshToken: false,
    primaryApp: primaryOn('connected', connectedAt),
    bots: [boundBot(ops, 'connected', connectedAt), boundBot(research, 'connected', connectedAt), unconfigured(release), unconfigured(scribe)],
    localChannelMappings: [...relayed, ...dms],
    unmappedLocalChannels: [LOCAL_CHANNELS[2]!, LOCAL_CHANNELS[3]!],
  };
  // 0.8.3: the per-bot apps relay every channel they are invited to.
  const discovered: SlackBridgeChannelMapping[] = [
    ...relayed,
    { gianConvId: 'ch-launch-plan', slackChannelId: 'C0EXAMPLE04', name: 'launch-plan', kind: 'channel' },
  ];
  const discovery: SlackBridgeStatus = {
    ...base,
    primaryApp: primaryOff(),
    hasUserToken: true,
    hasConfigurationToken: true,
    hasRefreshToken: true,
    localChannelMappings: [...discovered, ...dms],
    unmappedLocalChannels: [LOCAL_CHANNELS[2]!],
  };
  switch (scenario) {
    case 'discovery':
      return discovery;
    case 'syncing':
      return { ...discovery, syncing: true };
    case 'sync-error':
      return { ...discovery, syncErrorCode: 'missing_scope' };
    case 'undelivered': {
      const lost = (hours: number, minutes: number) => { const when = new Date(now); when.setHours(hours, minutes, 0, 0); return when.toISOString(); };
      return {
        ...discovery,
        undeliveredReplies: [
          { gianConvId: 'ch-design-review', name: 'design-review', kind: 'channel', at: lost(9, 38), reason: 'channel_archived', count: 1 },
          { gianConvId: 'dm-research', name: 'Research', kind: 'dm', at: lost(9, 21), reason: 'network', count: 3 },
          { gianConvId: 'ch-old-plan', deleted: true, at: lost(8, 5), reason: 'channel_not_found', count: 1 },
        ],
      };
    }
    case 'apps':
      return { ...discovery, hasUserToken: false };
    case 'setup':
      return {
        ...base, enabled: false, running: false, ownerSlackUserId: '', primaryApp: primaryOff(), lastSyncAt: undefined,
        bots: BOTS.map(unconfigured), localChannelMappings: [], unmappedLocalChannels: [...LOCAL_CHANNELS],
      };
    case 'empty':
      return { ...base, primaryApp: primaryOff(), bots: [], localChannelMappings: [], unmappedLocalChannels: [...LOCAL_CHANNELS] };
    case 'connecting':
      return {
        ...base, primaryApp: primaryOn('connecting', connectedAt),
        bots: [boundBot(ops, 'connecting', connectedAt), boundBot(research, 'connecting', connectedAt), unconfigured(release), unconfigured(scribe)],
      };
    case 'error':
      return {
        ...base,
        bots: [
          boundBot(ops, 'connected', connectedAt),
          boundBot(research, 'error', connectedAt, { lastError: 'apps.connections.open: invalid_auth', errorCode: 'invalid_auth' }),
          unconfigured(release), unconfigured(scribe),
        ],
      };
    case 'stopped':
      return {
        ...base, enabled: false, running: false, primaryApp: primaryOn('stopped', connectedAt),
        bots: [boundBot(ops, 'stopped', connectedAt), boundBot(research, 'stopped', connectedAt), unconfigured(release), unconfigured(scribe)],
      };
    case 'dm-error':
      return {
        ...base,
        bots: [
          boundBot(ops, 'connected', connectedAt, { dmChannelId: undefined, dmError: 'conversations.open: user_not_found', dmErrorCode: 'user_not_found' }),
          boundBot(research, 'connected', connectedAt), unconfigured(release), unconfigured(scribe),
        ],
        localChannelMappings: [...relayed, dms[1]!],
      };
    default:
      return base;
  }
}

const ok = { ok: true };

function verification(bot: SlackBridgeBot, ownerSet: boolean, fail: boolean): SlackBridgeVerification {
  return {
    ok: !fail,
    botId: bot.botId,
    team: TEAM,
    teamId: 'T0EXAMPLE01',
    botUser: bot.handle ?? bot.botId,
    authTest: ok,
    socketMode: fail ? { ok: false, error: 'invalid_auth', errorCode: 'invalid_auth' } : ok,
    dmOpen: ownerSet ? ok : { ok: false, skipped: true },
  };
}

function manifest(name: string, handle: string): string {
  // 0.8.3: traditional Messages only (no assistant view, scopes or events).
  return JSON.stringify({
    display_information: { name },
    features: {
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: handle },
    },
    settings: { socket_mode_enabled: true, event_subscriptions: { bot_events: ['app_mention', 'message.channels', 'message.groups', 'message.im', 'member_joined_channel'] } },
    oauth_config: { scopes: { bot: ['channels:history', 'channels:read', 'chat:write', 'files:write', 'groups:history', 'groups:read', 'im:history', 'im:write', 'reactions:write', 'users:read'] } },
  }, null, 2);
}

const APP_ID = /^A[A-Z0-9_]{2,31}$/;
const appLinks = (appId: string) => ({
  installUrl: `https://api.slack.com/apps/${appId}/install-on-team`,
  appTokenUrl: `https://api.slack.com/apps/${appId}/general`,
});

const never = () => new Promise<SlackFakeAnswer>(() => {});
const answer = (body: unknown, status = 200): Promise<SlackFakeAnswer> => Promise.resolve({ status, body });
const invalid = (error: string) => answer({ code: 'INVALID_ARGUMENT', error }, 400);
const notFound = (error: string) => answer({ code: 'NOT_FOUND', error }, 404);

export interface SlackFakeHost {
  status: SlackBridgeStatus;
  requests: SlackFakeRequest[];
  /** An answer for a Slack Bridge or capabilities URL; null for anything else. */
  handle(url: string, init?: RequestInit, stack?: string): Promise<SlackFakeAnswer> | null;
}

export function createSlackBridgeFakeHost(options: SlackFakeHostOptions = {}): SlackFakeHost {
  const scenario = options.scenario || 'connected';
  const hang = options.hang ?? null;
  const bindFails = options.bind === 'fail';
  // 0.8.3: a queued pass shows `syncing` for one read, then completes.
  let syncReadsLeft = 0;
  let nextApp = 11;
  const onboarding = options.onboarding || null;
  let renewedAt = 0;
  const host: SlackFakeHost = {
    status: seedStatus(scenario, options.now),
    requests: [],
    handle(url, init, stack) {
      const parsed = new URL(url, 'http://harness.invalid');
      const path = parsed.pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (path !== '/api/capabilities' && !path.startsWith('/api/slack-bridge/')) return null;
      let body: unknown = null;
      if (typeof init?.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
      host.requests.push({ method, path, ...(parsed.search ? { query: parsed.search } : {}), body, ...(stack ? { stack } : {}) });
      return (onboarding ? help(method, path, parsed.searchParams, (body ?? {}) as Record<string, unknown>) : null) ?? route(method, path, (body ?? {}) as Record<string, unknown>);
    },
  };

  const findBot = (botId: string) => host.status.bots.find(bot => bot.botId === botId);
  const putBot = (bot: SlackBridgeBot) => { host.status = { ...host.status, bots: host.status.bots.map(item => (item.botId === bot.botId ? bot : item)) }; };
  const nowIso = () => new Date().toISOString();

  /** The routes of a Host that helps to connect a bot; null for the others. */
  function help(method: string, path: string, query: URLSearchParams, body: Record<string, unknown>): Promise<SlackFakeAnswer> | null {
    const at = path.slice('/api/slack-bridge/'.length);
    const pair = (): SlackConfigTokenStatus => ({ configured: !!host.status.hasConfigurationToken, expires_at: renewedAt && renewedAt + 12 * 3600, last_rotated_at: renewedAt });
    const save = (saved: boolean) => { renewedAt = 0; host.status = { ...host.status, hasConfigurationToken: saved, hasRefreshToken: saved }; return answer(pair()); };
    switch (`${method} ${at}`) {
      case 'GET config-token/status': return answer(pair());
      case 'PUT config-token':
        if (!String(body.access_token).startsWith('xoxe.xoxp-') || !String(body.refresh_token).startsWith('xoxe-')) return invalid('invalid Slack configuration token pair');
        return save(true);
      case 'DELETE config-token': return save(false);
      case 'POST config-token/rotate':
        if (!host.status.hasConfigurationToken) return invalid('configuration token pair required');
        renewedAt = Math.floor((options.now ?? new Date()).getTime() / 1000);
        return answer(pair());
      case 'GET onboarding/prompt': {
        const bot = findBot(query.get('bot_id') ?? '');
        const app = query.get('app_id') ?? '';
        if (!bot || (app !== '' && !APP_ID.test(app))) return invalid('valid local bot_id and optional Slack app_id required');
        return answer({ bot_id: bot.botId, bot_name: bot.displayName, config_token_configured: pair().configured, app_id: app, prompt: `Onboard the local Gian bot: bot_id="${bot.botId}"${app && `, app_id=${app}`}` });
      }
      case 'POST apps/audit': {
        if (hang === 'apps') return never();
        if (!pair().configured) return invalid('configuration token required');
        const lacks = onboarding === 'lacks';
        const diff: SlackAppDiff = {
          missing_scopes: lacks ? ['files:write', 'reactions:write'] : [], missing_events: lacks ? ['member_joined_channel'] : [],
          socket_mode_enabled: !lacks, messages_tab_enabled: true, messages_tab_read_only_enabled: lacks, needs_update: lacks,
        };
        return answer({ ok: true, app_id: body.appId, general_url: appLinks(String(body.appId)).appTokenUrl, oauth_url: `https://api.slack.com/apps/${String(body.appId)}/oauth`, diff });
      }
      case 'POST apps/create': case 'POST apps/update':
        return route(method, path, body).then(result => (result.status === 200 ? { ...result, body: { ...(result.body as object), oauthUrl: `https://api.slack.com/apps/${(result.body as { appId: string }).appId}/oauth` } } : result));
      case 'POST onboarding/configure': {
        const bot = findBot(String(body.bot_id));
        if (!bot || !APP_ID.test(String(body.app_id))) return invalid('invalid bot, app or channel selection');
        if (!host.status.enabled && body.enable_bridge !== true) return invalid('owner approval to enable Slack Bridge required');
        if (bot.slackAppId !== body.app_id) return invalid('matching Keychain binding required');
        const live = onboarding !== 'offline';
        if (!host.status.enabled) void route('PUT', '/api/slack-bridge/config', { enabled: true });
        putBot({ ...findBot(bot.botId)!, connectionState: live ? 'connected' : 'connecting' });
        return answer({ ok: live, bot_user_id: `U0${bot.botId.toUpperCase().replace('-', '')}`, team_id: 'T0EXAMPLE01', socket_mode_connected: live, bound_channels: [] });
      }
      default: return null;
    }
  }

  function route(method: string, path: string, body: Record<string, unknown>): Promise<SlackFakeAnswer> {
    if (path === '/api/capabilities') {
      if (scenario === 'capabilities-404') return notFound('Not found');
      if (scenario === 'no-capability') return answer({ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'unsupported' } } });
      if (scenario === 'unavailable-unsupported') return answer({ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'unsupported' } } });
      if (scenario === 'unavailable-im') return answer({ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'im_unavailable' } } });
      return answer({ features: { slackBridge: true, slackBridgeStatus: { available: true } } });
    }
    const rest = path.slice('/api/slack-bridge/'.length).split('/').map(decodeURIComponent);
    const [head, id, tail] = rest;
    if (scenario === 'no-capability') return notFound('Not found');
    if (method === 'GET' && head === 'status') {
      if (scenario === 'load-error') return answer({ code: 'INTERNAL_ERROR', error: 'The bridge state could not be read.' }, 500);
      if (host.status.syncing && scenario !== 'syncing') {
        if (syncReadsLeft > 0) syncReadsLeft -= 1;
        else host.status = { ...host.status, syncing: false, lastSyncAt: nowIso(), syncErrorCode: undefined, undeliveredReplies: undefined };
      }
      return answer(host.status);
    }
    if (method === 'POST' && head === 'sync') {
      if (hang === 'sync') return never();
      if (!host.status.running) return answer({ code: 'BRIDGE_STOPPED', error: 'enable the Slack bridge first' }, 409);
      host.status = { ...host.status, syncing: true };
      syncReadsLeft = 1;
      return answer({ queued: true }, 202);
    }
    if (method === 'PUT' && head === 'apps' && id === 'tokens') {
      if (hang === 'apps') return never();
      const config = body.configurationToken;
      const refresh = body.refreshToken;
      if (typeof config !== 'string' || typeof refresh !== 'string') return invalid('supply both configurationToken and refreshToken');
      if ((config !== '' || refresh !== '') && (!config.startsWith('xoxe.xoxp-') || !refresh.startsWith('xoxe-'))) return invalid('invalid Slack configuration token pair');
      host.status = { ...host.status, hasConfigurationToken: config !== '', hasRefreshToken: refresh !== '' };
      return answer(host.status);
    }
    if (method === 'POST' && head === 'apps' && (id === 'create' || id === 'update' || id === 'delete')) {
      if (hang === 'apps') return never();
      const appId = typeof body.appId === 'string' ? body.appId : '';
      if (id !== 'create' && !APP_ID.test(appId)) return invalid('invalid app request; deletion requires confirmAppId equal to appId');
      if (id === 'create' && appId !== '') return invalid('invalid app request; deletion requires confirmAppId equal to appId');
      if (id === 'delete' && body.confirmAppId !== appId) return invalid('invalid app request; deletion requires confirmAppId equal to appId');
      if (!host.status.hasConfigurationToken) return invalid('configuration token required');
      if (id === 'delete') return answer({ ok: true, appId, status: 'deleted' });
      const bot = typeof body.botId === 'string' ? findBot(body.botId) : undefined;
      if (!bot) return notFound('Unknown bot');
      const created = id === 'create' ? `A0EXAMPLE${nextApp++}` : appId;
      return answer({ ok: true, appId: created, status: 'install_required', ...appLinks(created) });
    }
    if (method === 'GET' && head === 'manifest') {
      if (id === 'primary') return answer({ botId: 'primary', botName: 'Gian Bridge', manifestJson: manifest('Gian Bridge', 'gian-bridge') });
      const bot = id ? findBot(id) : undefined;
      if (!bot) return notFound('Unknown bot');
      return answer({ botId: bot.botId, botName: bot.displayName, botHandle: bot.handle, manifestJson: manifest(bot.displayName ?? bot.botId, bot.handle ?? bot.botId) });
    }
    if (method === 'PUT' && head === 'config') {
      if (hang === 'config') return never();
      const owner = body.ownerSlackUserId;
      if (typeof owner === 'string' && owner !== '' && !/^[UW][A-Z0-9_]{3,31}$/.test(owner)) return invalid('ownerSlackUserId must be a Slack member ID');
      let next: SlackBridgeStatus = { ...host.status };
      if (typeof body.enabled === 'boolean') {
        next.enabled = body.enabled;
        next.running = body.enabled;
        const state = body.enabled ? 'connected' : 'stopped';
        next.bots = next.bots.map(bot => (bot.configured ? { ...bot, connectionState: state, ...(body.enabled ? { connectedAt: nowIso() } : {}) } : bot));
        if (next.primaryApp.configured) next.primaryApp = { ...next.primaryApp, connectionState: state };
      }
      if (typeof owner === 'string') next.ownerSlackUserId = owner;
      if (typeof body.thinkingEmoji === 'string') next.thinkingEmoji = body.thinkingEmoji;
      if (typeof body.doneEmoji === 'string') next.doneEmoji = body.doneEmoji;
      if (typeof body.autoChannels === 'boolean') next.autoChannels = body.autoChannels;
      if (typeof body.userToken === 'string') {
        if (body.primaryUserToken !== undefined) return invalid('send only userToken');
        if (body.userToken !== '' && !body.userToken.startsWith('xoxp-')) return invalid('primaryUserToken must start with "xoxp-"');
        next.hasUserToken = body.userToken !== '';
      }
      const primary = { ...next.primaryApp };
      for (const kind of ['bot', 'app'] as const) {
        const key = `primary${kind[0]!.toUpperCase()}${kind.slice(1)}Token`;
        const value = body[key];
        if (typeof value !== 'string') continue;
        const setKey = `${kind}TokenSet` as 'botTokenSet';
        const maskKey = `${kind}TokenMasked` as 'botTokenMasked';
        if (value === '') { primary[setKey] = false; delete primary[maskKey]; } else { primary[setKey] = true; primary[maskKey] = mask(kind, value); }
      }
      primary.configured = primary.botTokenSet || primary.appTokenSet;
      if (!primary.configured) primary.connectionState = 'unconfigured';
      else if (primary.connectionState === 'unconfigured') primary.connectionState = next.enabled ? 'connected' : 'stopped';
      next.primaryApp = primary;
      if (body.channelMap && typeof body.channelMap === 'object') {
        const map = body.channelMap as Record<string, string>;
        const dmMappings = next.localChannelMappings.filter(mapping => mapping.kind === 'dm');
        if (Object.keys(map).some(key => dmMappings.some(mapping => mapping.gianConvId === key))) return invalid('channelMap must not contain direct messages');
        const mapped = Object.entries(map).map(([gianConvId, slackChannelId]) => {
          const local = LOCAL_CHANNELS.find(channel => channel.gianConvId === gianConvId);
          return { gianConvId, slackChannelId, ...(local?.name ? { name: local.name } : {}), kind: local?.kind ?? 'channel' };
        });
        next.localChannelMappings = [...mapped, ...dmMappings];
        next.unmappedLocalChannels = LOCAL_CHANNELS.filter(channel => !(channel.gianConvId in map));
      }
      next = { ...next };
      host.status = next;
      return answer(next);
    }
    if (head === 'bots' && id) {
      const bot = findBot(id);
      if (!bot) return notFound('Unknown bot');
      if (method === 'PUT' && !tail) {
        if (hang === 'bind') return never();
        const typed = typeof body.botToken === 'string' || typeof body.appToken === 'string';
        if (!typed && !bot.configured) return invalid('botToken and appToken are required');
        const ownerSet = host.status.ownerSlackUserId !== '';
        if (body.verify === true && bindFails && typed) {
          const result = verification(bot, ownerSet, true);
          return answer({ code: 'VERIFICATION_FAILED', error: 'Slack verification failed', verification: result }, 422);
        }
        const index = BOTS.findIndex(item => item.botId === bot.botId) + 1;
        const updated: SlackBridgeBot = {
          ...bot,
          configured: true,
          ...(typeof body.slackAppId === 'string' ? { slackAppId: body.slackAppId } : {}),
          botTokenSet: true,
          botTokenMasked: typeof body.botToken === 'string' ? mask('bot', body.botToken) : bot.botTokenMasked ?? mask('bot', null),
          appTokenSet: true,
          appTokenMasked: typeof body.appToken === 'string' ? mask('app', body.appToken) : bot.appTokenMasked ?? mask('app', null),
          connectionState: host.status.enabled ? 'connected' : 'stopped',
          connectedAt: nowIso(),
          ...(ownerSet ? { dmChannelId: `D0EXAMPLE0${index}` } : {}),
          dmError: undefined,
          dmErrorCode: undefined,
          lastError: undefined,
          errorCode: undefined,
        };
        putBot(updated);
        return answer({ bot: updated, ...(body.verify === true ? { verification: verification(updated, ownerSet, false) } : {}) });
      }
      if (method === 'DELETE' && !tail) {
        putBot({ ...unconfigured(BOTS.find(item => item.botId === bot.botId) ?? { botId: bot.botId }) });
        return answer({ ok: true, botId: bot.botId });
      }
      if (method === 'POST' && tail === 'test') {
        if (hang === 'test') return never();
        if (!bot.configured) return notFound('No saved tokens for this bot');
        return answer(verification(bot, host.status.ownerSlackUserId !== '', bot.connectionState === 'error'));
      }
    }
    if (method === 'POST' && head === 'primary' && id === 'test') {
      const userToken = typeof body.userToken === 'string' || host.status.hasUserToken === true;
      const result: SlackBridgePrimaryTestResult = {
        ok: true, team: TEAM, teamId: 'T0EXAMPLE01', botUser: 'gian-bridge',
        authTest: ok, socketMode: ok,
        userAuth: userToken ? ok : { ok: false, skipped: true },
        ...(userToken ? { userDisplay: 'morgan', userId: OWNER } : {}),
      };
      return answer(result);
    }
    if (method === 'DELETE' && head === 'channels' && id) {
      const mapping = host.status.localChannelMappings.find(item => item.gianConvId === id);
      if (!mapping) return notFound('Unknown channel');
      if (mapping.kind === 'dm') return invalid('Direct messages cannot be unmapped');
      const local = LOCAL_CHANNELS.find(channel => channel.gianConvId === id);
      host.status = {
        ...host.status,
        localChannelMappings: host.status.localChannelMappings.filter(item => item.gianConvId !== id),
        unmappedLocalChannels: local ? [...host.status.unmappedLocalChannels, local].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')) : host.status.unmappedLocalChannels,
      };
      return answer({ ok: true, gianConvId: id });
    }
    return notFound(`No route for ${method} ${path}`);
  }

  return host;
}
