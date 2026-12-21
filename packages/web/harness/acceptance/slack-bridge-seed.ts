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
 */
import type {
  SlackBridgeBot,
  SlackBridgeChannelMapping,
  SlackBridgeLocalChannel,
  SlackBridgePrimaryApp,
  SlackBridgePrimaryTestResult,
  SlackBridgeStatus,
  SlackBridgeVerification,
} from '../../src/api.js';

export type SlackScenario =
  | 'setup' | 'empty' | 'connected' | 'connecting' | 'error' | 'stopped' | 'dm-error'
  | 'unavailable-unsupported' | 'unavailable-im' | 'capabilities-404' | 'load-error';

export interface SlackFakeHostOptions {
  scenario?: string | null;
  /** A write that never answers. */
  hang?: string | null;
  /** `fail`: Connect and Replace answer 422 (the live connection step). */
  bind?: string | null;
  /** The clock for `connectedAt` (09:12 local on this day). */
  now?: Date;
}

export interface SlackFakeRequest {
  method: string;
  path: string;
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
  return { configured: false, botTokenSet: false, appTokenSet: false, userTokenSet: false, connectionState: 'unconfigured' };
}

function primaryOn(state: SlackBridgePrimaryApp['connectionState'], connectedAt: string): SlackBridgePrimaryApp {
  return {
    configured: true,
    botTokenSet: true, botTokenMasked: mask('bot', null),
    appTokenSet: true, appTokenMasked: mask('app', null),
    userTokenSet: false,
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
  const base: SlackBridgeStatus = {
    enabled: true,
    running: true,
    ownerSlackUserId: OWNER,
    thinkingEmoji: 'eyes',
    doneEmoji: 'white_check_mark',
    autoChannels: false,
    secretBackend: 'keychain',
    primaryApp: primaryOn('connected', connectedAt),
    bots: [boundBot(ops, 'connected', connectedAt), boundBot(research, 'connected', connectedAt), unconfigured(release), unconfigured(scribe)],
    localChannelMappings: [...relayed, ...dms],
    unmappedLocalChannels: [LOCAL_CHANNELS[2]!],
  };
  switch (scenario) {
    case 'setup':
      return {
        ...base, enabled: false, running: false, ownerSlackUserId: '', primaryApp: primaryOff(),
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
  return JSON.stringify({
    display_information: { name },
    features: { bot_user: { display_name: name } },
    settings: { socket_mode_enabled: true, event_subscriptions: { bot_events: ['app_mention', 'message.im'] } },
    oauth_config: { scopes: { bot: ['assistant:write', 'chat:write', 'im:history', 'im:write', 'reactions:write'] } },
    _example: `@${handle}`,
  }, null, 2);
}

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
      host.requests.push({ method, path, body, ...(stack ? { stack } : {}) });
      return route(method, path, (body ?? {}) as Record<string, unknown>);
    },
  };

  const findBot = (botId: string) => host.status.bots.find(bot => bot.botId === botId);
  const putBot = (bot: SlackBridgeBot) => { host.status = { ...host.status, bots: host.status.bots.map(item => (item.botId === bot.botId ? bot : item)) }; };
  const nowIso = () => new Date().toISOString();

  function route(method: string, path: string, body: Record<string, unknown>): Promise<SlackFakeAnswer> {
    if (path === '/api/capabilities') {
      if (scenario === 'capabilities-404') return notFound('Not found');
      if (scenario === 'unavailable-unsupported') return answer({ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'unsupported' } } });
      if (scenario === 'unavailable-im') return answer({ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'im_unavailable' } } });
      return answer({ features: { slackBridge: true, slackBridgeStatus: { available: true } } });
    }
    const rest = path.slice('/api/slack-bridge/'.length).split('/').map(decodeURIComponent);
    const [head, id, tail] = rest;
    if (method === 'GET' && head === 'status') {
      if (scenario === 'load-error') return answer({ code: 'INTERNAL_ERROR', error: 'The bridge state could not be read.' }, 500);
      return answer(host.status);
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
      const primary = { ...next.primaryApp };
      for (const kind of ['bot', 'app', 'user'] as const) {
        const key = `primary${kind[0]!.toUpperCase()}${kind.slice(1)}Token`;
        const value = body[key];
        if (typeof value !== 'string') continue;
        const setKey = `${kind}TokenSet` as 'botTokenSet';
        const maskKey = `${kind}TokenMasked` as 'botTokenMasked';
        if (value === '') { primary[setKey] = false; delete primary[maskKey]; } else { primary[setKey] = true; primary[maskKey] = mask(kind, value); }
      }
      primary.configured = primary.botTokenSet || primary.appTokenSet || primary.userTokenSet;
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
      const primary = host.status.primaryApp;
      const userToken = typeof body.userToken === 'string' || primary.userTokenSet;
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
