import { Hono, type Context } from 'hono';
import { createNodeWebSocket } from '@hono/node-ws';

import {
  ACCESS_TOKEN_TTL_MS,
  ACCOUNT_PROTOCOL,
  accountLoginStartSchema,
  accountLoginPollSchema,
  accountLoginStartedSchema,
  accountLoginResultSchema,
  AUTH_PROTOCOL,
  AUTH_SIGNED_AT_SKEW_MS,
  REFRESH_SLIDING_MS,
  RemoteProtocolError,
  adminCreateEnrollmentRequestSchema,
  deviceChallengeRequestSchema,
  deviceLoginRequestSchema,
  devicePushTokenDeleteRequestSchema,
  devicePushTokenRequestSchema,
  devicePushTokenResultSchema,
  generateCanonicalId,
  healthResultSchema,
  identityFingerprint,
  hostConnectorChallengeRequestSchema,
  hostConnectorLoginRequestSchema,
  hostCreatePairingRequestSchema,
  hostEnrollmentClaimRequestSchema,
  hostControllerEnrollmentClaimRequestSchema,
  hostHeartbeatRequestSchema,
  hostPushRequestSchema,
  hostPushResultSchema,
  hostUpdateProfileRequestSchema,
  hostRevokeDeviceRequestSchema,
  parseClosed,
  pairingClaimRequestSchema,
  pairingConfirmRequestSchema,
  parseRelayFrame,
  parseRelayHandshake,
  relayNoticeSchema,
  relayWsAuthSchema,
  selfRevokeRequestSchema,
  SERVER_IDENTITY_PROOF_TTL_MS,
  serverChallengePayload,
  serverIdentityProofPayload,
  serverIdentityProofRequestSchema,
  serverIdentityProofResultSchema,
  sessionLogoutRequestSchema,
  sessionRefreshRequestSchema,
  signBytes,
  wsTicketRequestSchema,
  type HostPushRequest,
  type HostPushStatus,
} from '@gian/remote-protocol';

import { type RemoteServerConfig } from './config.js';
import { hashSecret, hashesEqual, randomSecret } from './crypto-hash.js';
import { logError } from './logging.js';
import { SlidingWindowLimiter } from './auth/rate-limit.js';
import { clientAddress } from './auth/client-address.js';
import { clearRefreshCookie, readRefreshCookie, writeRefreshCookie } from './auth/cookies.js';
import { TokenStore } from './auth/tokens.js';
import { RemoteAccountPeers } from './auth/account-peers.js';
import { GitHubUpstreamError, RemoteAccountLogin } from './auth/account-login.js';
import { GitHubIdentityVerifier } from './auth/github-identity.js';
import { loadOrCreateServerIdentity, type ServerIdentity } from './auth/identity.js';
import { selfRevokePayload, verifyP256Signature } from './auth/signatures.js';
import { generatePairingCode, normalizePairingCode } from './pairing/codes.js';
import { PresenceService } from './presence/leases.js';
import { RelayRouter, type RelayPeer } from './relay/router.js';
import { applySecurityHeaders } from './static/headers.js';
import { loadAndVerifyManifest, type StaticManifest } from './static/manifest.js';
import { serveRuntimeConfig, serveStaticArtifact } from './static/serve.js';
import { openRemoteDatabase, type RemoteDb } from './storage/db.js';
import { RemoteRepositories, type DevicePairingRow } from './storage/repositories.js';
import { apnsNoticePayload, createApnsSender } from './push/apns.js';
import { installEnrollmentRoutes } from './enrollment-routes.js';
import { installControllerEnrollmentRoutes } from './controller-enrollment-routes.js';

export interface RemoteAppServices {
  db: RemoteDb;
  repos: RemoteRepositories;
  tokens: TokenStore;
  accounts: RemoteAccountPeers;
  presence: PresenceService;
  relay: RelayRouter;
  identity: ServerIdentity;
  config: RemoteServerConfig;
  limiter: SlidingWindowLimiter;
  manifest?: StaticManifest;
  finalizeDeviceRevoke: (hostId: string, deviceId: string) => void;
}

export interface RemoteAppHandle {
  app: Hono;
  services: RemoteAppServices;
  injectWebSocket: ReturnType<typeof createNodeWebSocket>['injectWebSocket'];
  shutdown(): void;
}

/** How a POST auth route is rate limited. Every bucket is per path.
 *  - address: one bucket per client address.
 *  - public: an unauthenticated, cheap, read-only answer every client asks
 *    for on every connect (the server identity proof). One bucket per client
 *    address at the looser identity-address limit, since a household's
 *    Hosts, controllers, phones and browsers share one address. No global
 *    cap: anyone filling it would keep every client from connecting.
 *  - guarded: an unauthenticated secret a client could guess (pairing code,
 *    enrollment token, admin token, enrollment page password). One bucket per
 *    client address, plus a global cap that rotating addresses or identities
 *    cannot get around.
 *  - identity: the request names a Host, controller, device or refresh family
 *    that only its key or secret holder can use. One bucket per identity,
 *    plus a looser one per client address, so one busy or hostile client
 *    cannot lock other identities out. */
type AuthRateRule =
  | { scope: 'address' }
  | { scope: 'public' }
  | { scope: 'guarded' }
  | { scope: 'identity'; from: 'body' | 'refresh_cookie' | 'bearer' };

const ADDRESS: AuthRateRule = { scope: 'address' };
const PUBLIC: AuthRateRule = { scope: 'public' };
const GUARDED: AuthRateRule = { scope: 'guarded' };
const BODY_IDENTITY: AuthRateRule = { scope: 'identity', from: 'body' };
const REFRESH_IDENTITY: AuthRateRule = { scope: 'identity', from: 'refresh_cookie' };
const BEARER_IDENTITY: AuthRateRule = { scope: 'identity', from: 'bearer' };

const AUTH_RATE_RULES = new Map<string, AuthRateRule>([
  ['/api/v1/account/start', ADDRESS],
  ['/api/v1/account/poll', ADDRESS],
  ['/api/v1/account/logout', ADDRESS],
  ['/api/v1/server-identity', PUBLIC],
  ['/api/v1/enrollment/login', GUARDED],
  ['/api/v1/enrollment/logout', GUARDED],
  ['/api/v1/enrollment/tokens', GUARDED],
  ['/api/v1/enrollment/controller-tokens', GUARDED],
  ['/api/v1/admin/host-enrollments', GUARDED],
  ['/api/v1/admin/controller-enrollments', GUARDED],
  ['/api/v1/host-enrollments/claim', GUARDED],
  ['/api/v1/controller-enrollments/claim', GUARDED],
  ['/api/v1/controller-enrollments/host-claim', BEARER_IDENTITY],
  ['/api/v1/controller-migrations/challenge', BODY_IDENTITY],
  ['/api/v1/controller-migrations/login', BODY_IDENTITY],
  ['/api/v1/host/connector-challenge', BODY_IDENTITY],
  ['/api/v1/host/connector-login', BODY_IDENTITY],
  ['/api/v1/pairings/claim', GUARDED],
  ['/api/v1/sessions/controller-challenge', BODY_IDENTITY],
  ['/api/v1/sessions/controller-login', BODY_IDENTITY],
  ['/api/v1/sessions/device-challenge', BODY_IDENTITY],
  ['/api/v1/sessions/device-login', BODY_IDENTITY],
  ['/api/v1/sessions/refresh', REFRESH_IDENTITY],
  ['/api/v1/sessions/logout', REFRESH_IDENTITY],
  ['/api/v1/ws-tickets', BEARER_IDENTITY],
  // POST registers the device's APNs token, DELETE removes it.
  ['/api/v1/devices/push-token', BEARER_IDENTITY],
]);

/** One address may front several identities: a desktop with several
 *  environments, or several people behind one NAT. Public routes take the
 *  same per-address limit. */
const IDENTITY_ADDRESS_LIMIT_FACTOR = 6;
/** A guarded path takes this many per-address limits from everyone together. */
const GUARDED_GLOBAL_LIMIT_FACTOR = 10;
const MAX_RATE_IDENTITY_CHARS = 64;
/** Push notices one Host may send through /api/v1/host/push per minute. */
const HOST_PUSH_LIMIT_PER_MINUTE = 120;
/** APNs requests in flight for one /api/v1/host/push request. */
const PUSH_SEND_CONCURRENCY = 5;
/** How long APNs keeps trying to deliver a notice. */
const PUSH_EXPIRY_MS = 24 * 60 * 60_000;

function rateIdentityPart(value: unknown): string | undefined {
  return typeof value === 'string' && value && value.length <= MAX_RATE_IDENTITY_CHARS ? value : undefined;
}

/** Run each item through run, at most limit at a time; results keep the
 *  items' order. */
async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function jsonError(code: string) {
  return {
    protocol: AUTH_PROTOCOL,
    error: { code, message: code },
  };
}

function bearer(header: string | undefined): string | undefined {
  if (!header?.startsWith('Bearer ')) return undefined;
  return header.slice(7).trim() || undefined;
}

function originAllowed(config: RemoteServerConfig, origin: string | undefined): boolean {
  if (!origin) return false;
  return config.allowedOrigins.includes(origin);
}

function familyIdFromCookie(cookie: string | undefined): string | undefined {
  if (!cookie?.includes('.')) return undefined;
  return cookie.slice(0, cookie.indexOf('.')) || undefined;
}

function authenticateRefreshCookie(input: {
  repos: RemoteRepositories;
  tokens: TokenStore;
  cookie: string | undefined;
  now: number;
  revokeOnMismatch: boolean;
  rejectRevokedController?: boolean;
}): ReturnType<RemoteRepositories['getSession']> | undefined {
  const familyId = familyIdFromCookie(input.cookie);
  if (!familyId || !input.cookie) return undefined;
  const family = input.repos.getSession(familyId);
  if (!family || family.revoked_at || family.absolute_expires_at <= input.now || family.sliding_expires_at <= input.now) {
    return undefined;
  }
  // Device refresh is the persistent credential. A GitHub peer expiry does not
  // invalidate it.
  if (!hashesEqual(hashSecret(input.cookie), family.current_refresh_hash)) {
    if (input.revokeOnMismatch) {
      input.repos.revokeFamily(family.id);
      input.tokens.revokeFamily(family.id);
    }
    return undefined;
  }
  if (input.rejectRevokedController
    && input.repos.getController(family.browser_installation_id)?.revoked_at) return undefined;
  return family;
}

export async function createRemoteApp(config: RemoteServerConfig): Promise<RemoteAppHandle> {
  let shuttingDown = false;
  // Push notices are off without the operator's APNs key. A key that cannot
  // sign fails here, before anything opens.
  const apnsSender = config.apns
    ? config.apnsSender ?? createApnsSender(config.apns, config.now)
    : undefined;
  const db = openRemoteDatabase(config.dataDir);
  const repos = new RemoteRepositories(db, config.now);
  const tokens = new TokenStore(config.now);
  const presence = new PresenceService(repos, config);
  const relay = new RelayRouter(config, presence);
  const identity = await loadOrCreateServerIdentity(config.dataDir);
  const accounts = new RemoteAccountPeers(db, identity.fingerprint, config.now,
    new GitHubIdentityVerifier(config.githubFetch));
  const accountLogin = new RemoteAccountLogin(accounts, config.now, config.githubClientId, config.githubFetch);
  const limiter = new SlidingWindowLimiter(config.now, config.authRateLimitPerMinute);
  const accountPollLimiter = new SlidingWindowLimiter(config.now, Math.max(30, config.authRateLimitPerMinute));
  const identityAddressLimiter = new SlidingWindowLimiter(config.now,
    config.authRateLimitPerMinute * IDENTITY_ADDRESS_LIMIT_FACTOR);
  const guardedGlobalLimiter = new SlidingWindowLimiter(config.now,
    config.authRateLimitPerMinute * GUARDED_GLOBAL_LIMIT_FACTOR);
  const pushLimiter = new SlidingWindowLimiter(config.now, HOST_PUSH_LIMIT_PER_MINUTE);
  const manifest = config.staticDir ? loadAndVerifyManifest(config.staticDir) : undefined;
  const services = {
    db, repos, tokens, accounts, presence, relay, identity, config, limiter, manifest,
  };

  const app = new Hono();
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
  const liveRoutes = new Map<string, { hostId: string; deviceId?: string; familyId?: string; close(): void }>();
  const hostKeyAlive = (hostId: string): boolean => {
    return repos.keyAdmittedHost(repos.getHost(hostId));
  };
  const routeAllowed = (route: { hostId: string; deviceId?: string; familyId?: string }): boolean => {
    if (!hostKeyAlive(route.hostId)) return false;
    if (!route.deviceId) return true;
    const pairing = repos.getPairing(route.deviceId);
    if (!repos.keyAdmittedPairing(pairing) || pairing!.host_id !== route.hostId) return false;
    if (repos.getController(pairing!.browser_installation_id)?.revoked_at) return false;
    const family = route.familyId ? repos.getSession(route.familyId) : undefined;
    if (!family || family.revoked_at !== null
      || family.browser_installation_id !== pairing!.browser_installation_id
      || family.absolute_expires_at <= config.now() || family.sliding_expires_at <= config.now()) return false;
    return true;
  };
  const closeUnauthorizedRoutes = () => {
    for (const [id, route] of liveRoutes) {
      if (routeAllowed(route)) continue;
      route.close();
      relay.detach(id);
      liveRoutes.delete(id);
    }
  };
  const accountLeaseTimer = setInterval(closeUnauthorizedRoutes, 1000);
  accountLeaseTimer.unref();

  /** The identity a request names, before the route checks any proof. */
  const rateIdentity = async (from: 'body' | 'refresh_cookie' | 'bearer', context: Context): Promise<string | undefined> => {
    if (from === 'refresh_cookie') return rateIdentityPart(familyIdFromCookie(readRefreshCookie(context)));
    if (from === 'bearer') {
      const token = bearer(context.req.header('authorization'));
      const record = token ? tokens.get(token) : undefined;
      return record ? `${record.role}:${record.deviceId ?? record.hostId}` : undefined;
    }
    // Hono caches the body, so the route still reads it. A malformed body
    // fails there as before.
    const body = await context.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    const hostId = rateIdentityPart(body?.host_id);
    const installationId = rateIdentityPart(body?.browser_installation_id);
    return hostId || installationId ? `${installationId ?? ''}/${hostId ?? ''}` : undefined;
  };
  const rateBuckets = async (rule: AuthRateRule, path: string, context: Context) => {
    const address = clientAddress(config, context);
    if (rule.scope === 'address') {
      const selected = path.endsWith('/account/poll') ? accountPollLimiter : limiter;
      return [{ limiter: selected, key: `${address}:${path}` }];
    }
    if (rule.scope === 'public') return [{ limiter: identityAddressLimiter, key: `${address}:${path}` }];
    if (rule.scope === 'guarded') {
      return [{ limiter, key: `${address}:${path}` }, { limiter: guardedGlobalLimiter, key: path }];
    }
    const identity = await rateIdentity(rule.from, context);
    return [
      // A request naming no usable identity keeps the strict per-address limit.
      { limiter, key: identity ? `identity:${identity}:${path}` : `${address}:${path}` },
      { limiter: identityAddressLimiter, key: `${address}:${path}` },
    ];
  };

  app.use('*', async (context, next) => {
    await next();
    applySecurityHeaders(context.res.headers, config.publicOrigin.startsWith('https://'));
  });

  app.use('/api/*', async (context, next) => {
    const origin = context.req.header('origin');
    if (origin && !originAllowed(config, origin)) {
      return context.json(jsonError('AUTH_REQUIRED'), 403);
    }
    if (originAllowed(config, origin)) {
      context.header('Access-Control-Allow-Origin', origin);
      context.header('Vary', 'Origin');
      context.header('Access-Control-Allow-Credentials', 'true');
    }
    const path = new URL(context.req.url).pathname;
    const rule = AUTH_RATE_RULES.get(path);
    if (rule && context.req.method !== 'GET' && context.req.method !== 'OPTIONS') {
      const buckets = await rateBuckets(rule, path, context);
      // A request is counted only once every bucket admits it.
      const blocked = buckets.filter((bucket) => bucket.limiter.blocked(bucket.key));
      if (blocked.length) {
        context.header('Retry-After', String(Math.max(
          ...blocked.map((bucket) => bucket.limiter.retryAfterSeconds(bucket.key)))));
        return context.json(jsonError('RATE_LIMITED'), 429);
      }
      for (const bucket of buckets) bucket.limiter.record(bucket.key);
    }
    await next();
  });

  app.get('/health', (context) => context.json(parseClosed(healthResultSchema, {
    ok: true,
    version: config.version,
    build_id: config.buildId,
  })));

  const closeEnrollment = installEnrollmentRoutes(app, config, repos);
  installControllerEnrollmentRoutes(app, config, repos, tokens, identity, closeUnauthorizedRoutes);

  app.post('/api/v1/server-identity', async context => {
    context.header('Cache-Control', 'no-store');
    const body = parseClosed(serverIdentityProofRequestSchema, await context.req.json());
    const expiresAt = config.now() + SERVER_IDENTITY_PROOF_TTL_MS;
    const payload = serverIdentityProofPayload({
      nonce: body.nonce,
      fingerprint: identity.fingerprint,
      expires_at: expiresAt,
    });
    const signature = await signBytes(identity.privateKey, new TextEncoder().encode(payload));
    return context.json(parseClosed(serverIdentityProofResultSchema, {
      protocol: AUTH_PROTOCOL,
      server_identity: {
        algorithm: 'P-256',
        public_key: identity.publicJwk,
        fingerprint: identity.fingerprint,
      },
      expires_at: expiresAt,
      signature,
    }));
  });

  app.post('/api/v1/account/start', async context => {
    context.header('Cache-Control', 'no-store');
    const body = parseClosed(accountLoginStartSchema, await context.req.json());
    return context.json(parseClosed(accountLoginStartedSchema, await accountLogin.start(body.peer)));
  });
  app.post('/api/v1/account/poll', async context => {
    context.header('Cache-Control', 'no-store');
    const body = parseClosed(accountLoginPollSchema, await context.req.json());
    const result = await accountLogin.poll(body.login_id, body.signature);
    closeUnauthorizedRoutes();
    return context.json(parseClosed(accountLoginResultSchema, result));
  });
  app.get('/api/v1/account/me', context => {
    context.header('Cache-Control', 'no-store');
    const peer = accounts.requireToken(bearer(context.req.header('authorization')));
    return context.json({ protocol: ACCOUNT_PROTOCOL, installation_id: peer.installation_id,
      role: peer.role, account: { provider: 'github', id: peer.github_account_id, login: peer.github_login },
      expires_at: peer.expires_at });
  });
  app.post('/api/v1/account/logout', context => {
    const peer = accounts.requireToken(bearer(context.req.header('authorization')));
    accounts.endAccountSession(peer.role, peer.installation_id);
    closeUnauthorizedRoutes();
    return context.json({ protocol: ACCOUNT_PROTOCOL, ok: true });
  });

  app.post('/api/v1/admin/host-enrollments', async (context) => {
    context.header('Cache-Control', 'no-store');
    const admin = bearer(context.req.header('authorization'));
    if (!admin || !hashesEqual(hashSecret(admin), hashSecret(config.adminToken))) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const body = parseClosed(adminCreateEnrollmentRequestSchema, await context.req.json());
    void body.github_account_id;
    const token = randomSecret();
    const created = repos.createEnrollment(token, body.label);
    return context.json({
      protocol: AUTH_PROTOCOL,
      enrollment_id: created.id,
      enrollment_token: token,
      expires_at: created.expires_at,
    });
  });

  app.post('/api/v1/host-enrollments/claim', async (context) => {
    const body = parseClosed(hostEnrollmentClaimRequestSchema, await context.req.json());
    const { host, refresh } = db.transaction(() => {
      const host = repos.claimEnrollment(body.enrollment_token, {
        name: body.host_name, public_key_jwk: JSON.stringify(body.host_public_key),
      });
      if (!host) throw new RemoteProtocolError('AUTH_REQUIRED', 'enrollment required');
      const controller = repos.admitHostController(host.id, 'macOS');
      if (controller === 'revoked') throw new RemoteProtocolError('CONTROLLER_REVOKED', 'controller admission revoked');
      if (controller !== 'admitted') throw new RemoteProtocolError('CONTROLLER_ALREADY_ADMITTED', 'controller key conflict');
      const refresh = randomSecret();
      repos.setHostCredential(host.id, refresh);
      return { host, refresh };
    })();
    return context.json({
      protocol: AUTH_PROTOCOL,
      host_id: host.id,
      connector_refresh_secret: refresh,
      server_identity: {
        algorithm: 'P-256',
        public_key: identity.publicJwk,
        fingerprint: identity.fingerprint,
      },
    });
  });

  app.post('/api/v1/host/connector-challenge', async (context) => {
    const body = parseClosed(hostConnectorChallengeRequestSchema, await context.req.json());
    if (!repos.getHost(body.host_id)) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const challenge = randomSecret();
    const created = repos.createConnectorChallenge(body.host_id, challenge, ACCESS_TOKEN_TTL_MS);
    const payload = serverChallengePayload({
      host_id: body.host_id,
      challenge_id: created.id,
      challenge,
      expires_at: created.expires_at,
      fingerprint: identity.fingerprint,
    });
    const signature = await signBytes(identity.privateKey, new TextEncoder().encode(payload));
    return context.json({
      protocol: AUTH_PROTOCOL,
      challenge_id: created.id,
      challenge,
      expires_at: created.expires_at,
      server_identity_fingerprint: identity.fingerprint,
      server_identity: {
        algorithm: 'P-256',
        public_key: identity.publicJwk,
        fingerprint: identity.fingerprint,
      },
      server_identity_signature: signature,
    });
  });

  app.post('/api/v1/host/connector-login', async (context) => {
    const body = parseClosed(hostConnectorLoginRequestSchema, await context.req.json());
    const host = repos.getHost(body.host_id);
    const creds = repos.getHostCredentials(body.host_id);
    if (!host || !creds) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const presented = hashSecret(body.refresh_secret);
    const matchesCurrent = hashesEqual(presented, creds.refresh_secret_hash);
    const matchesPrevious = Boolean(
      creds.previous_refresh_secret_hash
      && hashesEqual(presented, creds.previous_refresh_secret_hash),
    );
    if (!matchesCurrent && !matchesPrevious) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const ok = await verifyP256Signature(
      JSON.parse(host.public_key_jwk),
      body.challenge_id,
      body.signature,
    );
    if (!ok || !repos.consumeConnectorChallenge(body.challenge_id, body.host_id)) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const nextRefresh = randomSecret();
    if (matchesCurrent) repos.rotateHostCredential(host.id, nextRefresh);
    else repos.replaceCurrentRefreshHash(host.id, nextRefresh);
    const access = tokens.issue({ role: 'host', hostId: host.id });
    presence.heartbeat(host.id);
    return context.json({
      protocol: AUTH_PROTOCOL,
      connector_access_token: access.token,
      refresh_secret: nextRefresh,
      expires_at: access.expiresAt,
    });
  });

  const requireHost = (context: { req: { header: (name: string) => string | undefined } }) => {
    const token = bearer(context.req.header('authorization'));
    const record = token ? tokens.get(token) : undefined;
    if (!record || record.role !== 'host' || !hostKeyAlive(record.hostId)) return undefined;
    return record;
  };

  const requireDevice = (context: { req: { header: (name: string) => string | undefined } }) => {
    const token = bearer(context.req.header('authorization'));
    const record = token ? tokens.get(token) : undefined;
    if (!record || record.role !== 'device' || !record.deviceId || !record.familyId) return undefined;
    if (!routeAllowed(record)) return undefined;
    return record;
  };

  /** Close a pairing's live routes and access tokens. Once its installation
   *  has no other confirmed pairing, its refresh families end too. */
  const endPairingAccess = (hostId: string, pairing: DevicePairingRow): void => {
    relay.closeDevice(hostId, pairing.id);
    tokens.revokeDevice(pairing.id);
    repos.deletePushToken(pairing.id);
    const remaining = repos.listPairingsForBrowser(pairing.browser_installation_id)
      .filter((row) => row.confirmed_at && !row.revoked_at);
    if (remaining.length === 0) {
      repos.revokeBrowserFamilies(pairing.browser_installation_id);
    }
  };

  app.post('/api/v1/controller-enrollments/host-claim', async context => {
    context.header('Cache-Control', 'no-store');
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const body = parseClosed(hostControllerEnrollmentClaimRequestSchema, await context.req.json());
    const admitted = repos.admitHostController(hostAuth.hostId, body.platform);
    if (admitted === 'revoked') return context.json(jsonError('CONTROLLER_REVOKED'), 401);
    if (admitted !== 'admitted') return context.json(jsonError('CONTROLLER_ALREADY_ADMITTED'), 409);
    return context.json({
      protocol: AUTH_PROTOCOL,
      browser_installation_id: hostAuth.hostId,
      server_identity: {
        algorithm: 'P-256',
        public_key: identity.publicJwk,
        fingerprint: identity.fingerprint,
      },
    });
  });

  app.post('/api/v1/host/pairings', async (context) => {
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    parseClosed(hostCreatePairingRequestSchema, await context.req.json());
    const code = generatePairingCode();
    const nonce = randomSecret();
    const grant = repos.createPairingGrant(hostAuth.hostId, hashSecret(normalizePairingCode(code)), hashSecret(nonce));
    return context.json({
      protocol: AUTH_PROTOCOL,
      grant_id: grant.id,
      code,
      grant_nonce: nonce,
      expires_at: grant.expires_at,
    });
  });

  app.post('/api/v1/pairings/claim', async (context) => {
    const origin = context.req.header('origin');
    if (!originAllowed(config, origin)) return context.json(jsonError('AUTH_REQUIRED'), 403);
    const body = parseClosed(pairingClaimRequestSchema, await context.req.json());
    const admittedController = repos.getController(body.browser_installation_id);
    if (admittedController?.revoked_at) return context.json(jsonError('CONTROLLER_REVOKED'), 401);
    if (body.controller_admission === 1) {
      const token = bearer(context.req.header('authorization'));
      const access = token ? tokens.get(token) : undefined;
      if (!admittedController || !access || access.role !== 'controller'
        || access.installationId !== body.browser_installation_id) {
        return context.json(jsonError('CONTROLLER_NOT_ADMITTED'), 401);
      }
    } else if (admittedController) {
      return context.json(jsonError('CONTROLLER_NOT_ADMITTED'), 401);
    }
    const grant = body.code
      ? repos.findGrantByCodeHash(hashSecret(normalizePairingCode(body.code)))
      : repos.findGrantByNonceHash(hashSecret(body.grant_nonce!));
    if (!grant || grant.expires_at <= config.now() || grant.rejected_at || grant.consumed_at || grant.claimed_at) {
      if (grant && !grant.claimed_at) repos.recordGrantFailure(grant.id);
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    if (grant.failed_claims >= 5) return context.json(jsonError('AUTH_REQUIRED'), 401);
    if (!hostKeyAlive(grant.host_id)) return context.json(jsonError('AUTH_REQUIRED'), 401);
    // Reject a malformed controller key before a pending pairing is stored.
    // A presented GitHub account token is ignored: pairing is key possession
    // plus later Host confirmation, and account_peer_id stays null.
    await identityFingerprint(body.device_public_key);
    repos.revokeExpiredOrUnboundPairings(grant.host_id);
    if (repos.countHostPairings(grant.host_id) >= config.maxDevicesPerHost) {
      return context.json(jsonError('RATE_LIMITED'), 429);
    }
    const { pairing, replaced } = db.transaction(() => {
      repos.ensureBrowser(body.browser_installation_id);
      const created = repos.claimGrantAndUpsertPairing({
        grantId: grant.id,
        browserInstallationId: body.browser_installation_id,
        hostId: grant.host_id,
        publicKeyJwk: JSON.stringify(body.device_public_key),
        platform: body.platform,
        userAgent: body.user_agent,
        admittedControllerKeyJwk: body.controller_admission === 1 ? admittedController!.public_key_jwk : undefined,
      });
      if (!created) throw new RemoteProtocolError('AUTH_REQUIRED', 'pairing unavailable');
      return created;
    })();
    // The replaced pairing ends as a revoke would end it, without recording
    // its key as revoked when the new pairing holds the same key.
    if (replaced) endPairingAccess(grant.host_id, replaced);
    relay.notifyHost(grant.host_id, parseClosed(relayNoticeSchema, {
      protocol: 'gian.relay/1',
      type: 'pairing.claimed',
      host_id: grant.host_id,
      pairing_id: pairing.id,
      grant_id: grant.id,
      crypto_connection_id: pairing.crypto_connection_id ?? undefined,
      device_public_key: body.device_public_key,
      platform: body.platform,
      user_agent: body.user_agent,
      sent_at: config.now(),
    }));
    return context.json({
      protocol: AUTH_PROTOCOL,
      pairing_id: pairing.id,
      host_id: grant.host_id,
      status: 'pending_confirmation',
      crypto_connection_id: pairing.crypto_connection_id,
    });
  });

  app.post('/api/v1/pairings/:id/confirm', async (context) => {
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const body = parseClosed(pairingConfirmRequestSchema, await context.req.json());
    if (body.pairing_id !== context.req.param('id')) return context.json(jsonError('AUTH_REQUIRED'), 400);
    const pairing = repos.getPairing(body.pairing_id);
    if (!pairing || pairing.host_id !== hostAuth.hostId) return context.json(jsonError('AUTH_REQUIRED'), 401);
    db.transaction(() => {
      const grant = repos.confirmGrant(body.pairing_id, body.decision);
      if (!grant) throw new RemoteProtocolError('AUTH_REQUIRED', 'pairing unavailable');
      if (body.decision === 'confirm') {
        repos.confirmPairing(pairing.id);
        // Old rows may still carry a delegated GitHub peer. Extending that
        // lease is optional and must not block key confirmation.
        if (pairing.account_peer_id) {
          try { accounts.confirmBrowserDelegation(pairing.id); } catch { /* peer already ended */ }
        }
      } else repos.deletePairing(pairing.id);
    })();
    return context.json({
      protocol: AUTH_PROTOCOL,
      pairing_id: pairing.id,
      status: body.decision === 'confirm' ? 'confirmed' : 'rejected',
      device_id: body.decision === 'confirm' ? pairing.id : undefined,
      crypto_connection_id: body.decision === 'confirm' ? pairing.crypto_connection_id ?? undefined : undefined,
    });
  });

  app.post('/api/v1/sessions/device-challenge', async (context) => {
    if (!originAllowed(config, context.req.header('origin'))) {
      return context.json(jsonError('AUTH_REQUIRED'), 403);
    }
    const body = parseClosed(deviceChallengeRequestSchema, await context.req.json());
    if (repos.getController(body.browser_installation_id)?.revoked_at) {
      return context.json(jsonError('CONTROLLER_REVOKED'), 401);
    }
    const pairing = repos.getPairingByBrowserHost(body.browser_installation_id, body.host_id);
    if (!pairing || !repos.keyAdmittedPairing(pairing)) {
      return context.json(jsonError(pairing?.revoked_at ? 'DEVICE_REVOKED' : 'DEVICE_NOT_PAIRED'), 401);
    }
    if (repos.isDeviceRouteClosed(pairing.id)) return context.json(jsonError('DEVICE_REVOKED'), 401);
    const challenge = randomSecret();
    const created = repos.createDeviceChallenge(body.browser_installation_id, body.host_id, challenge, ACCESS_TOKEN_TTL_MS);
    return context.json({
      protocol: AUTH_PROTOCOL,
      challenge_id: created.id,
      challenge,
      expires_at: created.expires_at,
    });
  });

  app.post('/api/v1/sessions/device-login', async (context) => {
    if (!originAllowed(config, context.req.header('origin'))) {
      return context.json(jsonError('AUTH_REQUIRED'), 403);
    }
    const body = parseClosed(deviceLoginRequestSchema, await context.req.json());
    if (repos.getController(body.browser_installation_id)?.revoked_at) {
      return context.json(jsonError('CONTROLLER_REVOKED'), 401);
    }
    const pairing = repos.getPairingByBrowserHost(body.browser_installation_id, body.host_id);
    if (!pairing || !repos.keyAdmittedPairing(pairing)) {
      return context.json(jsonError(pairing?.revoked_at ? 'DEVICE_REVOKED' : 'DEVICE_NOT_PAIRED'), 401);
    }
    if (repos.isDeviceRouteClosed(pairing.id)) return context.json(jsonError('DEVICE_REVOKED'), 401);
    const ok = await verifyP256Signature(
      JSON.parse(pairing.public_key_jwk),
      body.challenge_id,
      body.signature,
    );
    if (!ok || !repos.consumeDeviceChallenge(body.challenge_id, body.browser_installation_id, body.host_id)) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const refreshSecret = randomSecret();
    const family = repos.createRefreshFamily(body.browser_installation_id, `${'pending'}.${refreshSecret}`);
    const cookie = `${family.id}.${refreshSecret}`;
    repos.db.prepare('UPDATE device_sessions SET current_refresh_hash = ? WHERE id = ?')
      .run(hashSecret(cookie), family.id);
    const access = tokens.issue({
      role: 'device',
      hostId: pairing.host_id,
      deviceId: pairing.id,
      familyId: family.id,
    });
    writeRefreshCookie(context, cookie, config.publicOrigin.startsWith('https://'), REFRESH_SLIDING_MS / 1000);
    let cryptoConnectionId = pairing.crypto_connection_id;
    if (!cryptoConnectionId) {
      cryptoConnectionId = generateCanonicalId();
      repos.setPairingCryptoConnectionId(pairing.id, cryptoConnectionId);
    }
    const enrolledHost = repos.getHost(pairing.host_id);
    if (!enrolledHost) return context.json(jsonError('AUTH_REQUIRED'), 401);
    return context.json({
      protocol: AUTH_PROTOCOL,
      access_token: access.token,
      expires_at: access.expiresAt,
      device_id: pairing.id,
      host_id: pairing.host_id,
      crypto_connection_id: cryptoConnectionId,
      host_public_key: JSON.parse(enrolledHost.public_key_jwk),
    });
  });

  app.post('/api/v1/sessions/refresh', async (context) => {
    const body = parseClosed(
      sessionRefreshRequestSchema,
      await context.req.json().catch(() => ({ protocol: AUTH_PROTOCOL })),
    );
    const cookie = readRefreshCookie(context);
    const family = authenticateRefreshCookie({
      repos,
      tokens,
      cookie,
      now: config.now(),
      revokeOnMismatch: true,
    });
    if (!family) {
      clearRefreshCookie(context, config.publicOrigin.startsWith('https://'));
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    if (repos.getController(family.browser_installation_id)?.revoked_at) {
      return context.json(jsonError('CONTROLLER_REVOKED'), 401);
    }
    const nextSecret = randomSecret();
    const nextCookie = `${family.id}.${nextSecret}`;
    const rotated = repos.rotateRefresh(family.id, family.current_refresh_hash, nextCookie);
    if (!rotated) {
      repos.revokeFamily(family.id);
      tokens.revokeFamily(family.id);
      clearRefreshCookie(context, config.publicOrigin.startsWith('https://'));
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const pairings = repos.listPairingsForBrowser(family.browser_installation_id)
      .filter((row) => row.browser_installation_id === family.browser_installation_id
        && repos.keyAdmittedPairing(row));
    const pairing = body.host_id
      ? pairings.find((row) => row.host_id === body.host_id)
      : pairings.length === 1
        ? pairings[0]
        : undefined;
    writeRefreshCookie(context, nextCookie, config.publicOrigin.startsWith('https://'), REFRESH_SLIDING_MS / 1000);
    if (!pairing) {
      return context.json(jsonError(body.host_id ? 'DEVICE_NOT_PAIRED' : 'AUTH_REQUIRED'), 401);
    }
    const access = tokens.issue({
      role: 'device',
      hostId: pairing.host_id,
      deviceId: pairing.id,
      familyId: family.id,
    });
    return context.json({
      protocol: AUTH_PROTOCOL,
      access_token: access.token,
      expires_at: access.expiresAt,
    });
  });

  app.post('/api/v1/sessions/logout', async (context) => {
    parseClosed(sessionLogoutRequestSchema, await context.req.json().catch(() => ({ protocol: AUTH_PROTOCOL })));
    const cookie = readRefreshCookie(context);
    const family = authenticateRefreshCookie({
      repos,
      tokens,
      cookie,
      now: config.now(),
      revokeOnMismatch: false,
    });
    if (family) {
      repos.revokeFamily(family.id);
      tokens.revokeFamily(family.id);
    }
    clearRefreshCookie(context, config.publicOrigin.startsWith('https://'));
    return context.json({ protocol: AUTH_PROTOCOL, ok: true });
  });

  app.post('/api/v1/ws-tickets', async (context) => {
    if (!originAllowed(config, context.req.header('origin'))) {
      return context.json(jsonError('AUTH_REQUIRED'), 403);
    }
    const device = requireDevice(context);
    if (!device) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const body = parseClosed(wsTicketRequestSchema, await context.req.json());
    const pairing = repos.getPairing(device.deviceId!);
    if (!pairing || pairing.host_id !== body.host_id || repos.isDeviceRouteClosed(pairing.id)) {
      return context.json(jsonError('DEVICE_REVOKED'), 401);
    }
    const ticket = randomSecret();
    const created = repos.createWsTicket({
      role: 'device',
      hostId: body.host_id,
      deviceId: pairing.id,
      familyId: device.familyId,
      ticket,
    });
    return context.json({
      protocol: AUTH_PROTOCOL,
      ticket,
      expires_at: created.expires_at,
    });
  });

  app.post('/api/v1/devices/push-token', async (context) => {
    context.header('Cache-Control', 'no-store');
    if (!originAllowed(config, context.req.header('origin'))) {
      return context.json(jsonError('AUTH_REQUIRED'), 403);
    }
    const device = requireDevice(context);
    if (!device) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const body = parseClosed(devicePushTokenRequestSchema, await context.req.json());
    const pairing = repos.getPairing(device.deviceId!);
    if (device.hostId !== body.host_id || !pairing || pairing.host_id !== body.host_id
      || repos.isDeviceRouteClosed(pairing.id)) {
      return context.json(jsonError('DEVICE_REVOKED'), 401);
    }
    if (config.apns?.topics && !config.apns.topics.includes(body.topic)) {
      return context.json(jsonError('INVALID_FRAME'), 400);
    }
    repos.upsertPushToken({
      deviceId: pairing.id,
      hostId: pairing.host_id,
      token: body.token.toLowerCase(),
      environment: body.environment,
      topic: body.topic,
    });
    return context.json(parseClosed(devicePushTokenResultSchema, { protocol: AUTH_PROTOCOL, ok: true }));
  });

  app.delete('/api/v1/devices/push-token', async (context) => {
    context.header('Cache-Control', 'no-store');
    if (!originAllowed(config, context.req.header('origin'))) {
      return context.json(jsonError('AUTH_REQUIRED'), 403);
    }
    const device = requireDevice(context);
    if (!device) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const body = parseClosed(devicePushTokenDeleteRequestSchema, await context.req.json());
    if (device.hostId !== body.host_id) return context.json(jsonError('DEVICE_REVOKED'), 401);
    // Removing a token is always allowed while the device can still sign in,
    // even with its route closed.
    repos.deletePushToken(device.deviceId!);
    return context.json(parseClosed(devicePushTokenResultSchema, { protocol: AUTH_PROTOCOL, ok: true }));
  });

  const signedRevokeNotice = (input: {
    hostId: string;
    deviceId: string;
    signedAt: number;
    signature: string;
    publicKeyJwk: string;
  }) => parseClosed(relayNoticeSchema, {
    protocol: 'gian.relay/1',
    type: 'device.revoked',
    host_id: input.hostId,
    device_id: input.deviceId,
    signed_at: input.signedAt,
    signature: input.signature,
    device_public_key: JSON.parse(input.publicKeyJwk),
    sent_at: config.now(),
  });

  const finalizeDeviceRevoke = (hostId: string, deviceId: string): void => {
    const pairing = repos.getPairing(deviceId);
    if (!pairing) {
      // A re-pair replaced this pairing; its late self-revoke ack has nothing
      // left to revoke.
      repos.markTombstoneDeliveredFor(hostId, deviceId);
      return;
    }
    if (pairing.host_id !== hostId) return;
    if (!pairing.revoked_at) repos.revokePairing(pairing.id);
    else repos.recordRevokedKey(pairing);
    endPairingAccess(hostId, pairing);
    repos.markTombstoneDeliveredFor(hostId, deviceId);
  };

  app.post('/api/v1/host/devices/:id/revoke', async (context) => {
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    parseClosed(hostRevokeDeviceRequestSchema, await context.req.json().catch(() => ({ protocol: AUTH_PROTOCOL })));
    const deviceId = context.req.param('id');
    const pairing = repos.getPairing(deviceId);
    if (pairing && pairing.host_id !== hostAuth.hostId) {
      return context.json(jsonError('DEVICE_NOT_PAIRED'), 401);
    }
    // Idempotent: with no pairing left under that id (a re-pair replaced and
    // deleted it), there is nothing to revoke, so the Host's revocation is
    // done. Older Hosts that never settle a refusal recover through this.
    finalizeDeviceRevoke(hostAuth.hostId, deviceId);
    return context.json({
      protocol: AUTH_PROTOCOL,
      host_id: hostAuth.hostId,
      device_id: deviceId,
      status: 'revoked',
    });
  });

  app.delete('/api/v1/hosts/:host_id/pairing', async (context) => {
    const body = parseClosed(selfRevokeRequestSchema, await context.req.json());
    const hostId = context.req.param('host_id');
    if (body.host_id !== hostId) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const device = requireDevice(context);
    const replayed = repos.findTombstoneBySignature(hostId, body.signature);
    const pairing = device?.deviceId
      ? repos.getPairing(device.deviceId)
      : replayed
        ? repos.getPairing(replayed.device_id)
        : undefined;
    if (!pairing || pairing.host_id !== hostId) return context.json(jsonError('DEVICE_NOT_PAIRED'), 401);
    if (device && (device.hostId !== hostId || device.deviceId !== pairing.id)) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    if (!device && !replayed) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const now = config.now();
    if (body.signed_at - now > AUTH_SIGNED_AT_SKEW_MS || now - body.signed_at > AUTH_SIGNED_AT_SKEW_MS) {
      return context.json(jsonError('AUTH_REQUIRED'), 401);
    }
    const ok = await verifyP256Signature(
      JSON.parse(pairing.public_key_jwk),
      selfRevokePayload({ hostId, deviceId: pairing.id, signedAt: body.signed_at }),
      body.signature,
    );
    if (!ok) return context.json(jsonError('AUTH_REQUIRED'), 401);
    repos.insertTombstone({
      hostId,
      deviceId: pairing.id,
      signedAt: body.signed_at,
      signature: body.signature,
      publicKeyJwk: pairing.public_key_jwk,
    });
    const notice = signedRevokeNotice({
      hostId,
      deviceId: pairing.id,
      signedAt: body.signed_at,
      signature: body.signature,
      publicKeyJwk: pairing.public_key_jwk,
    });
    if (pairing.revoked_at) {
      return context.json({
        protocol: AUTH_PROTOCOL,
        host_id: hostId,
        status: 'tombstoned',
      });
    }
    if (relay.hasHost(hostId)) {
      relay.closeDevice(hostId, pairing.id);
      relay.notifyHost(hostId, notice);
      return context.json({
        protocol: AUTH_PROTOCOL,
        host_id: hostId,
        status: 'pending_host',
      });
    }
    relay.closeDevice(hostId, pairing.id);
    tokens.revokeDevice(pairing.id);
    return context.json({
      protocol: AUTH_PROTOCOL,
      host_id: hostId,
      status: 'tombstoned',
    });
  });

  const hostsForFamily = (family: NonNullable<ReturnType<RemoteRepositories['getSession']>>) => (
    repos.getController(family.browser_installation_id)?.revoked_at ? [] : repos.listPairingsForBrowser(family.browser_installation_id)
      .filter((row) => row.browser_installation_id === family.browser_installation_id
        && repos.keyAdmittedPairing(row))
      .map((row) => {
        const host = repos.getHost(row.host_id);
        return {
          host_id: row.host_id,
          name: host?.name ?? 'host',
          online: presence.isOnline(row.host_id),
          pairing_status: 'confirmed' as const,
        };
      })
  );

  app.get('/api/v1/me', (context) => {
    const family = authenticateRefreshCookie({
      repos,
      tokens,
      cookie: readRefreshCookie(context),
      now: config.now(),
      revokeOnMismatch: false,
      rejectRevokedController: true,
    });
    if (!family) return context.json(jsonError('AUTH_REQUIRED'), 401);
    return context.json({
      protocol: AUTH_PROTOCOL,
      browser_installation_id: family.browser_installation_id,
      hosts: hostsForFamily(family),
    });
  });

  app.get('/api/v1/hosts', (context) => {
    const family = authenticateRefreshCookie({
      repos,
      tokens,
      cookie: readRefreshCookie(context),
      now: config.now(),
      revokeOnMismatch: false,
      rejectRevokedController: true,
    });
    if (!family) return context.json(jsonError('AUTH_REQUIRED'), 401);
    return context.json({ protocol: AUTH_PROTOCOL, hosts: hostsForFamily(family) });
  });

  app.post('/api/v1/host/profile', async (context) => {
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const body = parseClosed(hostUpdateProfileRequestSchema, await context.req.json());
    repos.renameHost(hostAuth.hostId, body.name);
    return context.json({ protocol: AUTH_PROTOCOL, host_id: hostAuth.hostId, name: body.name });
  });

  app.post('/api/v1/host/heartbeat', async (context) => {
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    parseClosed(hostHeartbeatRequestSchema, await context.req.json().catch(() => ({ protocol: AUTH_PROTOCOL })));
    const lease = presence.heartbeat(hostAuth.hostId);
    return context.json({ protocol: AUTH_PROTOCOL, lease_expires_at: lease });
  });

  /** A push goes only to an active, key-admitted pairing of the sending Host:
   *  the checks a device route passes, and no self-revoke pending. */
  const pushTargetAllowed = (hostId: string, deviceId: string): boolean => {
    const pairing = repos.getPairing(deviceId);
    if (!pairing || pairing.host_id !== hostId || !repos.keyAdmittedPairing(pairing)) return false;
    if (repos.getController(pairing.browser_installation_id)?.revoked_at) return false;
    return !repos.isDeviceRouteClosed(pairing.id);
  };

  const deliverPush = async (
    hostId: string,
    notice: HostPushRequest['notifications'][number],
  ): Promise<HostPushStatus> => {
    if (!apnsSender) return 'unavailable';
    if (!pushTargetAllowed(hostId, notice.device_id)) return 'rejected';
    const target = repos.getPushToken(notice.device_id);
    if (!target || target.host_id !== hostId) return 'no_token';
    const result = await apnsSender.send({
      token: target.token,
      environment: target.environment,
      topic: target.topic,
      collapseId: notice.collapse_id,
      payload: apnsNoticePayload({
        hostId,
        deviceId: notice.device_id,
        keyId: notice.key_id,
        collapseId: notice.collapse_id,
        ciphertext: notice.ciphertext,
      }),
      expiresAt: config.now() + PUSH_EXPIRY_MS,
    }).catch(() => ({ status: 'failed' as const, reason: 'send_error' }));
    // Only the token APNs refused goes: one registered meanwhile stays.
    if (result.status === 'unregistered') repos.deletePushToken(notice.device_id, target.token);
    if (result.status === 'rejected' || result.status === 'failed') {
      config.logger.warn(`apns push ${result.status}: ${result.reason ?? 'unknown'}`);
    }
    return result.status;
  };

  app.post('/api/v1/host/push', async (context) => {
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const body = parseClosed(hostPushRequestSchema, await context.req.json());
    // The cap counts notices, not requests.
    const limitKey = hostAuth.hostId;
    if (pushLimiter.remaining(limitKey) < body.notifications.length) {
      context.header('Retry-After', String(pushLimiter.retryAfterSeconds(limitKey)));
      return context.json(jsonError('RATE_LIMITED'), 429);
    }
    for (let index = 0; index < body.notifications.length; index += 1) pushLimiter.record(limitKey);
    const statuses = await mapWithConcurrency(body.notifications, PUSH_SEND_CONCURRENCY,
      (notice) => deliverPush(hostAuth.hostId, notice));
    return context.json(parseClosed(hostPushResultSchema, {
      protocol: AUTH_PROTOCOL,
      results: body.notifications.map((notice, index) => ({
        device_id: notice.device_id,
        status: statuses[index] ?? 'failed',
      })),
    }));
  });

  app.post('/api/v1/host/ws-tickets', async (context) => {
    const hostAuth = requireHost(context);
    if (!hostAuth) return context.json(jsonError('AUTH_REQUIRED'), 401);
    const ticket = randomSecret();
    const created = repos.createWsTicket({
      role: 'host',
      hostId: hostAuth.hostId,
      ticket,
    });
    return context.json({
      protocol: AUTH_PROTOCOL,
      ticket,
      expires_at: created.expires_at,
    });
  });

  app.get('/ws', upgradeWebSocket(() => ({
    onMessage(event, ws) {
      if (shuttingDown) { ws.close(1001, 'server_shutdown'); return; }
      try {
        const raw = typeof event.data === 'string' ? event.data : event.data.toString();
        const parsed = JSON.parse(raw) as { type?: string };
        if (parsed.type === 'ws.auth') {
          if ((ws as unknown as { __remoteConnectionId?: string }).__remoteConnectionId) {
            ws.close(4002, 'already_authenticated'); return;
          }
          const auth = parseClosed(relayWsAuthSchema, parsed);
          const ticket = repos.consumeWsTicket(auth.ticket);
          if (!ticket) {
            ws.close(4001, 'auth_required');
            return;
          }
          const route = { hostId: ticket.host_id, deviceId: ticket.device_id ?? undefined,
            familyId: ticket.family_id ?? undefined, close: () => ws.close(4001, 'account_required') };
          if (!routeAllowed(route)) { route.close(); return; }
          if (ticket.role === 'device') {
            const pairing = ticket.device_id ? repos.getPairing(ticket.device_id) : undefined;
            if (!pairing || pairing.revoked_at) {
              ws.close(4001, 'device_revoked');
              return;
            }
          } else {
            presence.heartbeat(ticket.host_id);
          }
          const connectionId = generateCanonicalId();
          const routeId = ticket.device_id ?? ticket.host_id;
          const peer: RelayPeer = {
            role: ticket.role,
            hostId: ticket.host_id,
            deviceId: ticket.device_id ?? undefined,
            routeId,
            connectionId,
            send(frame) {
              if (!routeAllowed(route)) { route.close(); return; }
              ws.send(JSON.stringify(frame));
            },
            close(reason) {
              ws.close(4003, reason);
            },
          };
          const socketState = ws as unknown as {
            __remoteConnectionId?: string;
            __remoteRole?: string;
            __remoteHostId?: string;
          };
          socketState.__remoteConnectionId = connectionId;
          socketState.__remoteRole = ticket.role;
          socketState.__remoteHostId = ticket.host_id;
          liveRoutes.set(connectionId, route);
          relay.attach(peer);
          ws.send(JSON.stringify({
            protocol: 'gian.relay/1',
            type: 'ws.bound',
            host_id: ticket.host_id,
            device_id: ticket.device_id ?? undefined,
            route_id: routeId,
            connection_id: connectionId,
            sent_at: config.now(),
          }));
          if (ticket.role === 'host') {
            relay.notifyDevices(ticket.host_id, parseClosed(relayNoticeSchema, {
              protocol: 'gian.relay/1',
              type: 'host.online',
              host_id: ticket.host_id,
              sent_at: config.now(),
            }));
            for (const tombstone of repos.pendingTombstones(ticket.host_id)) {
              if (!tombstone.signature || !tombstone.public_key_jwk) continue;
              ws.send(JSON.stringify(signedRevokeNotice({
                hostId: tombstone.host_id,
                deviceId: tombstone.device_id,
                signedAt: tombstone.signed_at,
                signature: tombstone.signature,
                publicKeyJwk: tombstone.public_key_jwk,
              })));
            }
          }
          return;
        }
        const socketState = ws as unknown as {
          __remoteConnectionId?: string;
          __remoteRole?: string;
          __remoteHostId?: string;
        };
        const connectionId = socketState.__remoteConnectionId;
        if (!connectionId) {
          ws.close(4001, 'auth_required');
          return;
        }
        const route = liveRoutes.get(connectionId);
        if (!route || !routeAllowed(route)) { ws.close(4001, 'account_required'); return; }
        if (parsed.type === 'crypto.offer' || parsed.type === 'crypto.accept') {
          relay.handleHandshake(connectionId, parseRelayHandshake(parsed));
          return;
        }
        if (parsed.type === 'device.revoked.ack') {
          const notice = parseClosed(relayNoticeSchema, parsed);
          if (socketState.__remoteRole !== 'host' || !notice.device_id || notice.host_id !== socketState.__remoteHostId) {
            ws.close(4002, 'invalid_frame');
            return;
          }
          finalizeDeviceRevoke(notice.host_id, notice.device_id);
          return;
        }
        parseRelayFrame(parsed);
        relay.handleFrame(connectionId, parsed);
      } catch (error) {
        logError(config.logger, error);
        const code = error instanceof RemoteProtocolError && error.code === 'HOST_OFFLINE' ? 4004 : 4002;
        ws.close(code, error instanceof RemoteProtocolError ? error.code : 'invalid_frame');
      }
    },
    onClose(_event, ws) {
      if (shuttingDown) return;
      const socketState = ws as unknown as {
        __remoteConnectionId?: string;
        __remoteRole?: string;
        __remoteHostId?: string;
      };
      const connectionId = socketState.__remoteConnectionId;
      if (connectionId) { relay.detach(connectionId); liveRoutes.delete(connectionId); }
      // A replaced Host socket must not mark the host offline while its
      // successor is already bound.
      if (
        socketState.__remoteRole === 'host'
        && socketState.__remoteHostId
        && !relay.hasHost(socketState.__remoteHostId)
      ) {
        presence.expire(socketState.__remoteHostId);
        relay.notifyDevices(socketState.__remoteHostId, parseClosed(relayNoticeSchema, {
          protocol: 'gian.relay/1',
          type: 'host.offline',
          host_id: socketState.__remoteHostId,
          sent_at: config.now(),
        }));
      }
    },
  })));

  app.get('/__gian_remote_runtime.js', (context) => {
    if (!manifest) return context.body('not found', 404);
    return serveRuntimeConfig(context, config.publicOrigin, manifest.build_id);
  });

  app.get('/*', (context) => {
    if (!config.staticDir || !manifest) return context.body('not found', 404);
    const served = serveStaticArtifact(context, config.staticDir, manifest);
    return served ?? context.body('not found', 404);
  });

  app.onError((error, context) => {
    logError(config.logger, error);
    if (error instanceof GitHubUpstreamError) {
      context.header('Retry-After', String(error.retryAfterSeconds));
      return context.json({ error: { code: 'UPSTREAM_FAILED' } }, 503);
    }
    if (error instanceof RemoteProtocolError) {
      return context.json(jsonError(error.code), error.code === 'AUTH_REQUIRED' ? 401 : 400);
    }
    return context.json(jsonError('INVALID_FRAME'), 400);
  });

  return {
    app,
    services: { ...services, finalizeDeviceRevoke } satisfies RemoteAppServices,
    injectWebSocket,
    shutdown() {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(accountLeaseTimer);
      accountLogin.close();
      closeEnrollment();
      accounts.close();
      apnsSender?.close();
      for (const route of liveRoutes.values()) route.close();
      liveRoutes.clear();
      relay.restart();
      db.close();
    },
  };
}
