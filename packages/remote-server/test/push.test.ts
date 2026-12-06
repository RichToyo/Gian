import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AUTH_PROTOCOL, MAX_PUSH_BATCH, generateCanonicalId } from '@gian/remote-protocol';

import { loadApnsConfig } from '../src/cli.js';
import {
  apnsProviderToken,
  classifyApnsResponse,
  createApnsSender,
  type ApnsSendInput,
  type ApnsSendResult,
  type ApnsSender,
} from '../src/push/apns.js';
import { enrollHost, makeRemoteTestApp, pairDevice } from './fixture.js';

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

const TOPIC = 'com.example.gian';
const TOKEN = 'ab'.repeat(32);
const KEY_ID = generateCanonicalId();
const CIPHERTEXT = Buffer.from('nonce-ciphertext-tag').toString('base64url');
const DAY_MS = 24 * 60 * 60_000;

const json = (method: 'POST' | 'DELETE', value: unknown, token?: string): RequestInit => ({ method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(value) });

function fakeApns(answer: (input: ApnsSendInput) => ApnsSendResult = () => ({ status: 'sent' })) {
  const sent: ApnsSendInput[] = [];
  const state = { closed: false };
  const sender: ApnsSender = {
    async send(input) {
      sent.push(input);
      return answer(input);
    },
    close() {
      state.closed = true;
    },
  };
  return { sender, sent, state };
}

async function pushApp(answer?: (input: ApnsSendInput) => ApnsSendResult) {
  const apns = fakeApns(answer);
  const app = await makeRemoteTestApp({ config: {
    apns: { keyId: 'KEY1234567', teamId: 'TEAM123456', privateKeyPem: 'unused with an injected sender', topics: [TOPIC] },
    apnsSender: apns.sender,
  } });
  return { ...app, apns };
}

function registerToken(fetch: Fetch, accessToken: string, hostId: string, overrides: Record<string, unknown> = {}) {
  return fetch('/api/v1/devices/push-token', json('POST', {
    protocol: AUTH_PROTOCOL, host_id: hostId, token: TOKEN, environment: 'sandbox', topic: TOPIC, ...overrides,
  }, accessToken));
}

function notice(deviceId: string, collapseId = 'session-1') {
  return { device_id: deviceId, key_id: KEY_ID, collapse_id: collapseId, ciphertext: CIPHERTEXT };
}

function push(fetch: Fetch, hostAccessToken: string, notifications: unknown[]) {
  return fetch('/api/v1/host/push', json('POST', { protocol: AUTH_PROTOCOL, notifications }, hostAccessToken));
}

async function statuses(response: Response): Promise<string[]> {
  assert.equal(response.status, 200);
  const body = await response.json() as { protocol: string; results: Array<{ device_id: string; status: string }> };
  assert.equal(body.protocol, AUTH_PROTOCOL);
  return body.results.map((result) => result.status);
}

test('a paired device registers, replaces and removes its APNs token', async () => {
  const f = await pushApp();
  try {
    const repos = f.handle.services.repos;
    const host = await enrollHost(f.fetch);
    const device = await pairDevice(f.fetch, host.accessToken, host.hostId);

    const registered = await registerToken(f.fetch, device.accessToken, host.hostId);
    assert.equal(registered.status, 200);
    assert.deepEqual(await registered.json(), { protocol: AUTH_PROTOCOL, ok: true });
    const stored = repos.getPushToken(device.deviceId);
    assert.equal(stored?.host_id, host.hostId);
    assert.equal(stored?.token, TOKEN);
    assert.equal(stored?.environment, 'sandbox');
    assert.equal(stored?.topic, TOPIC);

    // A new token replaces the previous one.
    const replaced = await registerToken(f.fetch, device.accessToken, host.hostId,
      { token: 'CD'.repeat(32), environment: 'production' });
    assert.equal(replaced.status, 200);
    assert.equal(repos.getPushToken(device.deviceId)?.token, 'cd'.repeat(32));
    assert.equal(repos.getPushToken(device.deviceId)?.environment, 'production');

    // A topic outside GIAN_REMOTE_APNS_TOPICS, another Host, a malformed
    // token and a Host credential are all refused and change nothing.
    assert.equal((await registerToken(f.fetch, device.accessToken, host.hostId, { topic: 'com.example.other' })).status, 400);
    assert.equal((await registerToken(f.fetch, device.accessToken, generateCanonicalId())).status, 401);
    assert.equal((await registerToken(f.fetch, device.accessToken, host.hostId, { token: 'not-hex' })).status, 400);
    assert.equal((await registerToken(f.fetch, host.accessToken, host.hostId)).status, 401);
    assert.equal(repos.getPushToken(device.deviceId)?.token, 'cd'.repeat(32));

    const removed = await f.fetch('/api/v1/devices/push-token',
      json('DELETE', { protocol: AUTH_PROTOCOL, host_id: host.hostId }, device.accessToken));
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { protocol: AUTH_PROTOCOL, ok: true });
    assert.equal(repos.getPushToken(device.deviceId), undefined);
  } finally { f.handle.shutdown(); }
});

test('a Host pushes encrypted notices only to its own registered devices', async () => {
  const f = await pushApp();
  try {
    const hostA = await enrollHost(f.fetch);
    const hostB = await enrollHost(f.fetch);
    const registered = await pairDevice(f.fetch, hostA.accessToken, hostA.hostId);
    const unregistered = await pairDevice(f.fetch, hostA.accessToken, hostA.hostId);
    const otherHosts = await pairDevice(f.fetch, hostB.accessToken, hostB.hostId);
    assert.equal((await registerToken(f.fetch, registered.accessToken, hostA.hostId)).status, 200);
    assert.equal((await registerToken(f.fetch, otherHosts.accessToken, hostB.hostId)).status, 200);
    const unknown = generateCanonicalId();

    const response = await push(f.fetch, hostA.accessToken, [
      notice(registered.deviceId, 'session-1:completed'),
      notice(otherHosts.deviceId),
      notice(unregistered.deviceId),
      notice(unknown),
    ]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      protocol: AUTH_PROTOCOL,
      results: [
        { device_id: registered.deviceId, status: 'sent' },
        { device_id: otherHosts.deviceId, status: 'rejected' },
        { device_id: unregistered.deviceId, status: 'no_token' },
        { device_id: unknown, status: 'rejected' },
      ],
    });
    assert.deepEqual(f.apns.sent, [{
      token: TOKEN,
      environment: 'sandbox',
      topic: TOPIC,
      collapseId: 'session-1:completed',
      payload: {
        aps: {
          alert: { title: 'Gian', body: 'New activity in a conversation' },
          'mutable-content': 1,
          sound: 'default',
          'thread-id': 'session-1:completed',
        },
        gian: { v: 1, host_id: hostA.hostId, device_id: registered.deviceId, key_id: KEY_ID, c: CIPHERTEXT },
      },
      expiresAt: f.clock.now + DAY_MS,
    }]);

    // Only a Host credential may push.
    assert.equal((await push(f.fetch, registered.accessToken, [notice(registered.deviceId)])).status, 401);
    f.handle.shutdown();
    assert.equal(f.apns.state.closed, true);
  } finally { f.handle.shutdown(); }
});

test('a token APNs no longer accepts is deleted', async () => {
  const f = await pushApp(() => ({ status: 'unregistered', reason: 'Unregistered' }));
  try {
    const host = await enrollHost(f.fetch);
    const device = await pairDevice(f.fetch, host.accessToken, host.hostId);
    assert.equal((await registerToken(f.fetch, device.accessToken, host.hostId)).status, 200);

    assert.deepEqual(await statuses(await push(f.fetch, host.accessToken, [notice(device.deviceId)])), ['unregistered']);
    assert.equal(f.handle.services.repos.getPushToken(device.deviceId), undefined);
    assert.deepEqual(await statuses(await push(f.fetch, host.accessToken, [notice(device.deviceId)])), ['no_token']);
    assert.equal(f.apns.sent.length, 1);
  } finally { f.handle.shutdown(); }
});

test('without APNs settings every notice is unavailable', async () => {
  const f = await makeRemoteTestApp();
  try {
    const host = await enrollHost(f.fetch);
    const device = await pairDevice(f.fetch, host.accessToken, host.hostId);
    // Without a topic list any bundle id registers.
    assert.equal((await registerToken(f.fetch, device.accessToken, host.hostId, { topic: 'com.example.any' })).status, 200);
    assert.deepEqual(await statuses(await push(f.fetch, host.accessToken,
      [notice(device.deviceId), notice(generateCanonicalId())])), ['unavailable', 'unavailable']);
  } finally { f.handle.shutdown(); }
});

test('a pairing that ends takes its push token with it', async () => {
  const f = await pushApp();
  try {
    const host = await enrollHost(f.fetch);
    const device = await pairDevice(f.fetch, host.accessToken, host.hostId);
    assert.equal((await registerToken(f.fetch, device.accessToken, host.hostId)).status, 200);
    const revoked = await f.fetch(`/api/v1/host/devices/${device.deviceId}/revoke`,
      json('POST', { protocol: AUTH_PROTOCOL }, host.accessToken));
    assert.equal(revoked.status, 200);
    assert.equal(f.handle.services.repos.getPushToken(device.deviceId), undefined);
    assert.deepEqual(await statuses(await push(f.fetch, host.accessToken, [notice(device.deviceId)])), ['rejected']);
    assert.equal(f.apns.sent.length, 0);
  } finally { f.handle.shutdown(); }
});

test('each Host may push 120 notices a minute', async () => {
  const f = await pushApp();
  try {
    const host = await enrollHost(f.fetch);
    const device = await pairDevice(f.fetch, host.accessToken, host.hostId);
    assert.equal((await registerToken(f.fetch, device.accessToken, host.hostId)).status, 200);
    const batch = Array.from({ length: MAX_PUSH_BATCH }, () => notice(device.deviceId));
    for (let index = 0; index < 120 / MAX_PUSH_BATCH; index += 1) {
      assert.equal((await push(f.fetch, host.accessToken, batch)).status, 200);
    }
    const limited = await push(f.fetch, host.accessToken, [notice(device.deviceId)]);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.deepEqual(await limited.json(), {
      protocol: AUTH_PROTOCOL, error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
    });
    assert.equal(f.apns.sent.length, 120);

    // Another Host has its own budget.
    const other = await enrollHost(f.fetch);
    assert.deepEqual(await statuses(await push(f.fetch, other.accessToken, [notice(generateCanonicalId())])), ['rejected']);

    f.clock.tick(60_001);
    assert.deepEqual(await statuses(await push(f.fetch, host.accessToken, [notice(device.deviceId)])), ['sent']);
  } finally { f.handle.shutdown(); }
});

test('APNs answers map to sent, unregistered, rejected and failed', () => {
  assert.deepEqual(classifyApnsResponse(200, ''), { status: 'sent' });
  assert.deepEqual(classifyApnsResponse(410, '{"reason":"Unregistered","timestamp":1764460800000}'),
    { status: 'unregistered', reason: 'Unregistered' });
  for (const reason of ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']) {
    assert.deepEqual(classifyApnsResponse(400, JSON.stringify({ reason })), { status: 'unregistered', reason });
  }
  assert.deepEqual(classifyApnsResponse(400, '{"reason":"BadCollapseId"}'), { status: 'rejected', reason: 'BadCollapseId' });
  assert.deepEqual(classifyApnsResponse(403, '{"reason":"ExpiredProviderToken"}'),
    { status: 'rejected', reason: 'ExpiredProviderToken' });
  assert.deepEqual(classifyApnsResponse(429, '{"reason":"TooManyRequests"}'), { status: 'rejected', reason: 'TooManyRequests' });
  assert.deepEqual(classifyApnsResponse(503, '{"reason":"ServiceUnavailable"}'),
    { status: 'failed', reason: 'ServiceUnavailable' });
  assert.deepEqual(classifyApnsResponse(500, 'not json'), { status: 'failed', reason: 'HTTP 500' });
});

test('the provider token is an ES256 JWT for the key id and team', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const token = apnsProviderToken({ keyId: 'KEY1234567', teamId: 'TEAM123456', key: privateKey, issuedAt: 1_764_460_800_999 });
  assert.equal(token.split('.').length, 3);
  const [header = '', claims = '', signature = ''] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')), { alg: 'ES256', kid: 'KEY1234567' });
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')), { iss: 'TEAM123456', iat: 1_764_460_800 });
  assert.equal(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')), true);
});

test('the APNs client accepts only a P-256 PKCS#8 key', () => {
  const pem = (namedCurve: string) => generateKeyPairSync('ec', {
    namedCurve,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
  const settings = { keyId: 'KEY1234567', teamId: 'TEAM123456' };
  // Building the client opens no connection.
  createApnsSender({ ...settings, privateKeyPem: pem('prime256v1') }, () => 0).close();
  assert.throws(() => createApnsSender({ ...settings, privateKeyPem: pem('secp384r1') }, () => 0), /P-256/);
  assert.throws(() => createApnsSender({ ...settings, privateKeyPem: 'not a key' }, () => 0), /PKCS#8/);
});

test('APNs settings need the key, its id and the team id', () => {
  assert.equal(loadApnsConfig({ GIAN_REMOTE_APNS_KEY_ID: 'KEY1234567', GIAN_REMOTE_APNS_TEAM_ID: 'TEAM123456' }), undefined);
  assert.equal(loadApnsConfig({ GIAN_REMOTE_APNS_KEY: 'pem', GIAN_REMOTE_APNS_TEAM_ID: 'TEAM123456' }), undefined);
  assert.deepEqual(loadApnsConfig({
    GIAN_REMOTE_APNS_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
    GIAN_REMOTE_APNS_KEY_ID: ' KEY1234567 ',
    GIAN_REMOTE_APNS_TEAM_ID: 'TEAM123456',
    GIAN_REMOTE_APNS_TOPICS: ' com.example.gian , com.example.beta ,',
  }), {
    keyId: 'KEY1234567',
    teamId: 'TEAM123456',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
    topics: ['com.example.gian', 'com.example.beta'],
  });
  const dir = mkdtempSync(join(tmpdir(), 'gian-remote-apns-'));
  const keyFile = join(dir, 'AuthKey.p8');
  writeFileSync(keyFile, '-----BEGIN PRIVATE KEY-----\nfile\n-----END PRIVATE KEY-----\n');
  assert.deepEqual(loadApnsConfig({
    GIAN_REMOTE_APNS_KEY_FILE: keyFile,
    GIAN_REMOTE_APNS_KEY: 'ignored when a key file is set',
    GIAN_REMOTE_APNS_KEY_ID: 'KEY1234567',
    GIAN_REMOTE_APNS_TEAM_ID: 'TEAM123456',
  }), {
    keyId: 'KEY1234567',
    teamId: 'TEAM123456',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nfile\n-----END PRIVATE KEY-----',
  });
});
