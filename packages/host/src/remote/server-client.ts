import {
  ACCESS_TOKEN_TTL_MS,
  AUTH_PROTOCOL,
  ACCOUNT_PROTOCOL,
  accountLoginStartedSchema,
  accountLoginResultSchema,
  remoteAccountChallengePayload,
  remoteAccountIdentitySchema,
  generateCanonicalId,
  type AccountLoginStarted,
  type AccountLoginResult,
  hostConnectorChallengeResultSchema,
  hostEnrollmentClaimResultSchema,
  hostPushResultSchema,
  controllerChallengeResultSchema,
  controllerEnrollmentClaimResultSchema,
  controllerLoginResultSchema,
  isRemoteErrorCode,
  parseClosed,
  RemoteProtocolError,
  type HostEnrollmentClaimResult,
  type HostPushRequest,
  type HostPushResult,
} from '@gian/remote-protocol';
import type { RemoteServerAuthClient } from './connector.js';
import type { RemoteIdentityMaterial } from './identity.js';
import type { RemoteAccountCredential } from '@gian/shared';

export class RemoteAccountRetryError extends Error {
  constructor(readonly retryAfterSeconds: number) { super('remote_account_unavailable'); }
}

/** Rejected locally, before an enrollment token can reach the Server. */
export class RemoteAccountRequiredError extends RemoteProtocolError {
  constructor() { super('AUTH_REQUIRED', 'Remote GitHub login required'); }
}

/** The connector logs in again this long before its access token expires,
 *  so no Host→Server call presents a token the Server already dropped. */
export const CONNECTOR_TOKEN_RENEW_MARGIN_MS = 2 * 60_000;

export class HttpRemoteServerAuthClient implements RemoteServerAuthClient {
  private accessToken: string | null = null;
  /** When the connector token expires, by this Mac's clock. */
  private accessTokenExpiresAt = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly identity: RemoteIdentityMaterial,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  currentAccessToken(): string | null {
    return this.accessToken;
  }

  /** Whether the connector token outlives the renewal margin. The Server
   *  issues it for ACCESS_TOKEN_TTL_MS; counting from when the login was
   *  sent keeps a skewed clock on either side from stretching it. */
  accessTokenFresh(): boolean {
    return this.accessToken !== null && this.now() < this.accessTokenExpiresAt - CONNECTOR_TOKEN_RENEW_MARGIN_MS;
  }

  async existingAccount(role: 'host' | 'controller'): Promise<RemoteAccountCredential | null> {
    const origin = new URL(this.baseUrl).origin;
    await this.identity.ensurePublic();
    const saved = await this.identity.getAccountSession?.(origin, role);
    if (!saved || saved.expiresAt <= Date.now()) return null;
    if (saved.serverOrigin !== origin || saved.role !== role) throw new RemoteProtocolError('AUTH_REQUIRED', 'account scope mismatch');
    // pollAccountLogin stores result.account_token, minted with randomSecret()
    // by RemoteAccountPeers. Only return that opaque Gian secret to its issuer;
    // Host never receives or forwards the App's GitHub OAuth credential.
    const opaqueRemoteSessionToken = saved.token;
    let result: Record<string, unknown>;
    try { result = await this.request('/api/v1/account/me', {}, opaqueRemoteSessionToken, 'GET'); }
    catch (error) {
      if (error instanceof RemoteProtocolError && error.code === 'AUTH_REQUIRED') return null;
      throw error;
    }
    const account = parseClosed(remoteAccountIdentitySchema, result.account, 'AUTH_REQUIRED');
    if (result.protocol !== ACCOUNT_PROTOCOL || result.installation_id !== saved.installationId
      || result.role !== role || account.id !== saved.accountId
      || typeof result.expires_at !== 'number' || result.expires_at <= Date.now()) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'account binding mismatch');
    }
    return { ...saved, accountLogin: account.login, expiresAt: Math.min(saved.expiresAt, result.expires_at) };
  }

  async startAccountLogin(role: 'host' | 'controller' = 'host'): Promise<AccountLoginStarted> {
    const identity = await this.identity.ensurePublic();
    const started = parseClosed(accountLoginStartedSchema, await this.request('/api/v1/account/start', {
      protocol: ACCOUNT_PROTOCOL,
      peer: { role, installation_id: generateCanonicalId(), public_key: identity.public_key },
    }));
    const saved = await this.identity.getAccountSession?.(new URL(this.baseUrl).origin, role);
    if (saved && saved.serverFingerprint !== started.challenge.server_identity_fingerprint) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'Server identity changed');
    }
    return started;
  }

  async pollAccountLogin(started: AccountLoginStarted): Promise<AccountLoginResult> {
    const signature = await this.identity.sign(new TextEncoder().encode(remoteAccountChallengePayload(started.challenge)));
    const result = parseClosed(accountLoginResultSchema, await this.request('/api/v1/account/poll', {
      protocol: ACCOUNT_PROTOCOL, login_id: started.login_id, signature,
    }));
    if (result.status === 'authorized') {
      if (!this.identity.setAccountSession || result.installation_id !== started.challenge.peer.installation_id
        || result.role !== started.challenge.peer.role) throw new RemoteProtocolError('AUTH_REQUIRED', 'account binding mismatch');
      const origin = new URL(this.baseUrl).origin;
      const previous = await this.identity.getAccountSession?.(origin, result.role);
      await this.identity.setAccountSession(origin, {
        role: result.role, serverOrigin: origin, serverFingerprint: started.challenge.server_identity_fingerprint,
        installationId: result.installation_id, accountId: result.account.id, accountLogin: result.account.login,
        token: result.account_token, expiresAt: result.expires_at,
      }, result.role);
      if (previous && previous.token !== result.account_token) {
        await this.request('/api/v1/account/logout', { protocol: ACCOUNT_PROTOCOL }, previous.token).catch(() => undefined);
      }
    }
    return result;
  }

  async claimEnrollment(input: {
    enrollmentToken: string;
    hostName: string;
    hostVersion: string;
    hostPublicKey: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  }): Promise<HostEnrollmentClaimResult> {
    const response = await this.request('/api/v1/host-enrollments/claim', {
      protocol: AUTH_PROTOCOL,
      enrollment_token: input.enrollmentToken,
      host_name: input.hostName,
      host_version: input.hostVersion,
      host_public_key: input.hostPublicKey,
    });
    return parseClosed(hostEnrollmentClaimResultSchema, response);
  }

  async claimHostController(platform: string): Promise<{ browser_installation_id: string; server_identity: { fingerprint: string } }> {
    if (!this.accessToken) throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    const response = await this.request('/api/v1/controller-enrollments/host-claim', {
      protocol: AUTH_PROTOCOL,
      platform,
    }, this.accessToken);
    return parseClosed(controllerEnrollmentClaimResultSchema, response);
  }

  async controllerLogin(installationId: string, sign: (bytes: Uint8Array) => Promise<string>): Promise<{
    controller_access_token: string;
    expires_at: number;
    browser_installation_id: string;
  }> {
    const challenge = parseClosed(controllerChallengeResultSchema, await this.request('/api/v1/sessions/controller-challenge', {
      protocol: AUTH_PROTOCOL,
      browser_installation_id: installationId,
    }));
    const response = await this.request('/api/v1/sessions/controller-login', {
      protocol: AUTH_PROTOCOL,
      browser_installation_id: installationId,
      challenge_id: challenge.challenge_id,
      signature: await sign(new TextEncoder().encode(challenge.challenge_id)),
    });
    return parseClosed(controllerLoginResultSchema, response);
  }

  async challenge(hostId: string): Promise<{
    challenge_id: string;
    challenge: string;
    expires_at: number;
    server_identity_fingerprint: string;
    server_identity: {
      algorithm: 'P-256';
      public_key: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
      fingerprint: string;
    };
    server_identity_signature: string;
  }> {
    const response = await this.request('/api/v1/host/connector-challenge', {
      protocol: AUTH_PROTOCOL,
      host_id: hostId,
    });
    return parseClosed(hostConnectorChallengeResultSchema, response);
  }

  async login(input: {
    hostId: string;
    challengeId: string;
    signature: string;
    refreshSecret: string;
  }): Promise<{ connector_access_token: string; refresh_secret: string }> {
    const sentAt = this.now();
    const response = await this.request('/api/v1/host/connector-login', {
      protocol: AUTH_PROTOCOL,
      host_id: input.hostId,
      challenge_id: input.challengeId,
      signature: input.signature,
      refresh_secret: input.refreshSecret,
    });
    this.accessToken = String(response.connector_access_token);
    this.accessTokenExpiresAt = sentAt + ACCESS_TOKEN_TTL_MS;
    await this.identity.setRefreshSecret(String(response.refresh_secret));
    return {
      connector_access_token: String(response.connector_access_token),
      refresh_secret: String(response.refresh_secret),
    };
  }

  async heartbeat(_hostId: string): Promise<void> {
    if (!this.accessToken) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    }
    await this.request('/api/v1/host/heartbeat', { protocol: AUTH_PROTOCOL }, this.accessToken);
  }

  /** Hand end-to-end encrypted notices (wire.push_v1) to the Server, which
   *  delivers them through APNs without reading them. */
  async push(notifications: HostPushRequest['notifications']): Promise<HostPushResult> {
    if (!this.accessToken) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    }
    const response = await this.request('/api/v1/host/push', { protocol: AUTH_PROTOCOL, notifications }, this.accessToken);
    return parseClosed(hostPushResultSchema, response);
  }

  async hostWsTicket(): Promise<string> {
    if (!this.accessToken) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    }
    const response = await this.request('/api/v1/host/ws-tickets', { protocol: AUTH_PROTOCOL }, this.accessToken);
    return String(response.ticket);
  }

  async renameHost(name: string): Promise<void> {
    if (!this.accessToken) throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    await this.request('/api/v1/host/profile', { protocol: AUTH_PROTOCOL, name }, this.accessToken);
  }

  async createPairing(): Promise<{
    grant_id: string;
    code: string;
    grant_nonce: string;
    expires_at: number;
  }> {
    if (!this.accessToken) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    }
    const response = await this.request('/api/v1/host/pairings', { protocol: AUTH_PROTOCOL }, this.accessToken);
    return {
      grant_id: String(response.grant_id),
      code: String(response.code),
      grant_nonce: String(response.grant_nonce),
      expires_at: Number(response.expires_at),
    };
  }

  async revokeDevice(deviceId: string): Promise<void> {
    if (!this.accessToken) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    }
    await this.request(`/api/v1/host/devices/${deviceId}/revoke`, {
      protocol: AUTH_PROTOCOL,
    }, this.accessToken);
  }

  async confirmPairing(pairingId: string, decision: 'confirm' | 'reject'): Promise<{
    pairing_id: string;
    status: 'confirmed' | 'rejected';
    device_id?: string;
    crypto_connection_id?: string;
  }> {
    if (!this.accessToken) {
      throw new RemoteProtocolError('AUTH_REQUIRED', 'Host connector is not logged in');
    }
    const response = await this.request(`/api/v1/pairings/${pairingId}/confirm`, {
      protocol: AUTH_PROTOCOL,
      pairing_id: pairingId,
      decision,
    }, this.accessToken);
    return {
      pairing_id: String(response.pairing_id),
      status: response.status === 'confirmed' ? 'confirmed' : 'rejected',
      ...(typeof response.device_id === 'string' ? { device_id: response.device_id } : {}),
      ...(typeof response.crypto_connection_id === 'string'
        ? { crypto_connection_id: response.crypto_connection_id }
        : {}),
    };
  }

  private async request(
    path: string,
    body: Record<string, unknown>,
    accessToken?: string,
    method: 'GET' | 'POST' = 'POST',
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (!path.startsWith('/api/v1/account/')) {
      // A live GitHub session may still be attached for account-scoped
      // execution. Enrollment, pairing, and reconnect do not require it.
      const account = await this.identity.getAccountSession?.(new URL(this.baseUrl).origin, 'host');
      if (account && account.expiresAt > Date.now()) headers['x-gian-account-token'] = account.token;
    }
    if (accessToken) headers.authorization = `Bearer ${accessToken}`;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), this.timeoutMs);
    timeout.unref?.();
    let response: Response;
    try {
      response = await this.fetchFn(new URL(path, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`).toString(), {
        method,
        redirect: 'error',
        headers,
        body: method === 'GET' ? undefined : JSON.stringify(body),
        signal: abort.signal,
      });
    } catch {
      throw new RemoteProtocolError('HOST_OFFLINE', abort.signal.aborted
        ? 'remote server request timed out' : 'remote server connection failed');
    } finally {
      clearTimeout(timeout);
    }
    if (response.status >= 500 || response.status === 429) {
      const delay = Number(response.headers.get('retry-after'));
      if (path.startsWith('/api/v1/account/')) {
        throw new RemoteAccountRetryError(Number.isFinite(delay) ? Math.min(60, Math.max(5, delay)) : 5);
      }
      // A rate limit keeps its code and the Server's Retry-After, so a
      // reconnect waits exactly that long.
      if (response.status === 429) {
        throw new RemoteProtocolError('RATE_LIMITED', 'remote server rate limited this Mac',
          Number.isFinite(delay) && delay > 0 ? { retryAfterSeconds: delay } : undefined);
      }
      throw new RemoteProtocolError('HOST_OFFLINE', 'remote server temporarily unavailable');
    }
    const json = await response.json() as Record<string, unknown> & { error?: { code?: string } };
    if (!response.ok) {
      const code = json.error?.code ?? 'AUTH_REQUIRED';
      if (isRemoteErrorCode(code)) {
        throw new RemoteProtocolError(code, `remote server ${response.status}`);
      }
      throw new Error(code);
    }
    return json;
  }
}
