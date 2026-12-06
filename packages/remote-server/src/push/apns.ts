import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, constants as http2Constants, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';

import { type Clock } from '../clock.js';
import type { RemoteApnsConfig } from '../config.js';

export type ApnsEnvironment = 'sandbox' | 'production';

export interface ApnsSendInput {
  /** The device token (hex). Never logged. */
  token: string;
  environment: ApnsEnvironment;
  topic: string;
  collapseId: string;
  /** The JSON payload. Never logged. */
  payload: unknown;
  /** Unix ms after which APNs stops trying to deliver it. */
  expiresAt: number;
}

export interface ApnsSendResult {
  status: 'sent' | 'unregistered' | 'rejected' | 'failed';
  /** APNs' reason or the transport failure; never the token or payload. */
  reason?: string;
}

export interface ApnsSender {
  send(input: ApnsSendInput): Promise<ApnsSendResult>;
  close(): void;
}

const APNS_ORIGINS: Record<ApnsEnvironment, string> = {
  production: 'https://api.push.apple.com:443',
  sandbox: 'https://api.sandbox.push.apple.com:443',
};
/** APNs refuses provider tokens older than an hour and throttles renewals
 *  more frequent than every 20 minutes. */
const PROVIDER_TOKEN_RENEW_MS = 40 * 60_000;
/** Well inside the Host's 10 s request timeout for a typical batch (one
 *  round of PUSH_SEND_CONCURRENCY sends). */
const REQUEST_TIMEOUT_MS = 5_000;
/** APNs answers 403 with these when the provider token is stale or was
 *  refused; the next send signs a new one instead of waiting 40 minutes. */
const PROVIDER_TOKEN_REASONS = new Set(['ExpiredProviderToken', 'InvalidProviderToken']);
/** A session idle this long is closed, so a connection a NAT dropped
 *  silently is not the one the next notice waits on. */
const SESSION_IDLE_MS = 10 * 60_000;
const MAX_RESPONSE_CHARS = 4_096;
/** 400 reasons meaning the token will never work again. */
const UNREGISTERED_REASONS = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']);

/** The APNs payload for one end-to-end encrypted notice. The visible fallback
 *  text never carries conversation content; the Notification Service
 *  Extension replaces it with the decrypted notice. */
export function apnsNoticePayload(input: {
  hostId: string;
  deviceId: string;
  keyId: string;
  collapseId: string;
  ciphertext: string;
}) {
  return {
    aps: {
      alert: { title: 'Gian', body: 'New activity in a conversation' },
      'mutable-content': 1,
      sound: 'default',
      'thread-id': input.collapseId,
    },
    gian: { v: 1, host_id: input.hostId, device_id: input.deviceId, key_id: input.keyId, c: input.ciphertext },
  };
}

/** The ES256 provider token (JWT) APNs authenticates the operator with. */
export function apnsProviderToken(input: { keyId: string; teamId: string; key: KeyObject; issuedAt: number }): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: input.keyId })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ iss: input.teamId, iat: Math.floor(input.issuedAt / 1000) }))
    .toString('base64url');
  const signingInput = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(signingInput), { key: input.key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${signature.toString('base64url')}`;
}

/** Map an APNs answer: 410, or 400 for a dead token, unregisters it; any
 *  other 4xx is a rejection; 5xx and anything else is a failure. */
export function classifyApnsResponse(status: number, body: string): ApnsSendResult {
  if (status === 200) return { status: 'sent' };
  const reason = apnsReason(body);
  if (status === 410 || (status === 400 && reason !== undefined && UNREGISTERED_REASONS.has(reason))) {
    return { status: 'unregistered', reason: reason ?? 'Unregistered' };
  }
  if (status >= 400 && status < 500) return { status: 'rejected', reason: reason ?? `HTTP ${status}` };
  return { status: 'failed', reason: reason ?? (status ? `HTTP ${status}` : 'no_status') };
}

function apnsReason(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { reason?: unknown } | null;
    const reason = parsed?.reason;
    return typeof reason === 'string' && /^[A-Za-z]{1,64}$/.test(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

function transportReason(error: unknown): string {
  if (!(error instanceof Error)) return 'transport_error';
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && code ? code : error.name;
}

/** The .p8 provider key. A misconfigured key fails at startup, not on the
 *  first notice. */
function loadProviderKey(pem: string): KeyObject {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    key = undefined;
  }
  if (!key) throw new Error('the APNs key is not a readable PKCS#8 private key');
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('the APNs key must be a P-256 (ES256) key');
  }
  return key;
}

/** An APNs client over node:http2: one session per APNs host, reused until
 *  it closes, errors or idles out, and a provider token renewed every 40
 *  minutes. It never logs tokens or payloads. */
export function createApnsSender(config: RemoteApnsConfig, now: Clock): ApnsSender {
  const key = loadProviderKey(config.privateKeyPem);
  const sessions = new Map<ApnsEnvironment, ClientHttp2Session>();
  let providerToken: { value: string; issuedAt: number } | undefined;
  let closed = false;

  const currentProviderToken = (): string => {
    const at = now();
    if (!providerToken || at - providerToken.issuedAt >= PROVIDER_TOKEN_RENEW_MS || at < providerToken.issuedAt) {
      providerToken = {
        value: apnsProviderToken({ keyId: config.keyId, teamId: config.teamId, key, issuedAt: at }),
        issuedAt: at,
      };
    }
    return providerToken.value;
  };

  const retire = (environment: ApnsEnvironment, session: ClientHttp2Session): void => {
    if (sessions.get(environment) === session) sessions.delete(environment);
    if (!session.closed && !session.destroyed) session.close();
  };

  const sessionFor = (environment: ApnsEnvironment): ClientHttp2Session => {
    const current = sessions.get(environment);
    if (current && !current.closed && !current.destroyed) return current;
    const created = connect(APNS_ORIGINS[environment]);
    const forget = () => {
      if (sessions.get(environment) === created) sessions.delete(environment);
    };
    // A session error is answered by its streams; without a listener it
    // would throw.
    created.on('error', forget);
    created.on('goaway', forget);
    created.on('close', forget);
    created.setTimeout(SESSION_IDLE_MS, () => retire(environment, created));
    created.unref();
    sessions.set(environment, created);
    return created;
  };

  return {
    send(input) {
      if (closed) return Promise.resolve<ApnsSendResult>({ status: 'failed', reason: 'closed' });
      return new Promise<ApnsSendResult>((resolveSend) => {
        let session: ClientHttp2Session | undefined;
        let stream: ClientHttp2Stream | undefined;
        let settled = false;
        const finish = (result: ApnsSendResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveSend(result);
        };
        const timer = setTimeout(() => {
          finish({ status: 'failed', reason: 'timeout' });
          if (stream && !stream.closed) stream.close(http2Constants.NGHTTP2_CANCEL);
          // A request that never answers suggests a dead connection.
          if (session) retire(input.environment, session);
        }, REQUEST_TIMEOUT_MS);
        let status = 0;
        let response = '';
        try {
          const client = sessionFor(input.environment);
          session = client;
          const request = client.request({
            ':method': 'POST',
            ':path': `/3/device/${input.token}`,
            authorization: `bearer ${currentProviderToken()}`,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'apns-topic': input.topic,
            'apns-collapse-id': input.collapseId,
            'apns-expiration': String(Math.max(0, Math.floor(input.expiresAt / 1000))),
            'content-type': 'application/json',
          });
          stream = request;
          request.setEncoding('utf8');
          request.on('response', (headers) => {
            status = Number(headers[':status'] ?? 0);
          });
          request.on('data', (chunk: string | Buffer) => {
            if (response.length < MAX_RESPONSE_CHARS) response += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          });
          request.on('end', () => {
            const result = classifyApnsResponse(status, response);
            if (result.status === 'rejected' && result.reason !== undefined && PROVIDER_TOKEN_REASONS.has(result.reason)) {
              providerToken = undefined;
            }
            finish(result);
          });
          request.on('error', (error: Error) => finish({ status: 'failed', reason: transportReason(error) }));
          request.on('close', () => finish(status
            ? classifyApnsResponse(status, response)
            : { status: 'failed', reason: 'stream_closed' }));
          request.end(JSON.stringify(input.payload));
        } catch (error) {
          finish({ status: 'failed', reason: transportReason(error) });
        }
      });
    },
    close() {
      closed = true;
      for (const session of sessions.values()) {
        if (!session.closed && !session.destroyed) session.close();
      }
      sessions.clear();
    },
  };
}
