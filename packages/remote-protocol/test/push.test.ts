import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceptRemoteHello, createRemoteHello, devicePushTokenDeleteRequestSchema, devicePushTokenRequestSchema,
  generateCanonicalId, hostPushRequestSchema, hostPushResultSchema, MAX_PUSH_BATCH, MAX_PUSH_CIPHERTEXT_CHARS,
  parseRemoteMethodParams, pushNoticeSchema, REMOTE_METHOD_RESULTS,
} from '../src/index.js';

const key = Buffer.alloc(32, 7).toString('base64url');

test('push v1 requires an explicit client opt-in and mutual negotiation', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'fixture' };
  const web = createRemoteHello(identity.deviceId, 'remote-web');
  assert.equal(web.capabilities.includes('wire.push_v1'), false, 'the default hello never asks for pushes');
  assert.equal(acceptRemoteHello(web, identity).negotiated_capabilities.includes('wire.push_v1'), false);
  const phone = createRemoteHello(identity.deviceId, 'gian-ios', { pushV1: true });
  assert.equal(phone.capabilities.includes('wire.session_directory_v1'), false, 'opting in to one feature opts in to no other');
  assert.equal(acceptRemoteHello(phone, identity).negotiated_capabilities.includes('wire.push_v1'), true);
});

test('push.configure needs a 32-byte key, a key id and events only when enabling', () => {
  const keyId = generateCanonicalId();
  const events = { completed: true, waiting: true, failed: false };
  assert.doesNotThrow(() => parseRemoteMethodParams('push.configure', { enabled: true, key, key_id: keyId, events }));
  assert.doesNotThrow(() => parseRemoteMethodParams('push.configure', { enabled: false }));
  for (const params of [
    { enabled: true, key_id: keyId, events },
    { enabled: true, key, events },
    { enabled: true, key, key_id: keyId },
    { enabled: true, key: Buffer.alloc(16, 7).toString('base64url'), key_id: keyId, events },
    { enabled: true, key: Buffer.alloc(32, 7).toString('base64'), key_id: keyId, events },
    { enabled: true, key, key_id: 'NOT-AN-ID', events },
    { enabled: true, key, key_id: keyId, events: { completed: true, waiting: true } },
    { enabled: true, key, key_id: keyId, events, extra: 1 },
  ]) assert.throws(() => parseRemoteMethodParams('push.configure', params), JSON.stringify(params));
  assert.equal(REMOTE_METHOD_RESULTS['push.configure'].safeParse({ enabled: true }).success, true);
  assert.equal(REMOTE_METHOD_RESULTS['push.configure'].safeParse({ enabled: true, key }).success, false);
});

test('the notice plaintext is closed and bounded', () => {
  const notice = { v: 1, kind: 'completed', host_id: generateCanonicalId(), session_id: generateCanonicalId(),
    title: 'Fix the login bug', body: 'Done.', at: 1764460800000 };
  assert.equal(pushNoticeSchema.safeParse(notice).success, true);
  assert.equal(pushNoticeSchema.safeParse({ ...notice, v: 2 }).success, false);
  assert.equal(pushNoticeSchema.safeParse({ ...notice, kind: 'started' }).success, false);
  assert.equal(pushNoticeSchema.safeParse({ ...notice, title: 'x'.repeat(121) }).success, false);
  assert.equal(pushNoticeSchema.safeParse({ ...notice, body: 'x'.repeat(241) }).success, false);
  assert.equal(pushNoticeSchema.safeParse({ ...notice, path: '/Users/me' }).success, false);
});

test('push token and Host push requests are closed and bounded', () => {
  const hostId = generateCanonicalId();
  const token = { protocol: 'gian.remote.auth/1', host_id: hostId, token: 'ab'.repeat(32), environment: 'sandbox', topic: 'dev.gian.ios' };
  assert.equal(devicePushTokenRequestSchema.safeParse(token).success, true);
  assert.equal(devicePushTokenRequestSchema.safeParse({ ...token, token: 'zz'.repeat(32) }).success, false);
  assert.equal(devicePushTokenRequestSchema.safeParse({ ...token, environment: 'staging' }).success, false);
  assert.equal(devicePushTokenRequestSchema.safeParse({ ...token, topic: 'dev gian' }).success, false);
  assert.equal(devicePushTokenDeleteRequestSchema.safeParse({ protocol: 'gian.remote.auth/1', host_id: hostId }).success, true);
  assert.equal(devicePushTokenDeleteRequestSchema.safeParse({ ...token }).success, false);

  const notification = { device_id: generateCanonicalId(), key_id: generateCanonicalId(), collapse_id: 's:abc.completed',
    ciphertext: Buffer.alloc(64, 1).toString('base64url') };
  const push = { protocol: 'gian.remote.auth/1', notifications: [notification] };
  assert.equal(hostPushRequestSchema.safeParse(push).success, true);
  assert.equal(hostPushRequestSchema.safeParse({ ...push, notifications: [] }).success, false);
  assert.equal(hostPushRequestSchema.safeParse({ ...push, notifications: Array(MAX_PUSH_BATCH + 1).fill(notification) }).success, false);
  assert.equal(hostPushRequestSchema.safeParse({ ...push, notifications: [{ ...notification, collapse_id: 'a b' }] }).success, false);
  assert.equal(hostPushRequestSchema.safeParse({ ...push, notifications: [{ ...notification,
    ciphertext: 'A'.repeat(MAX_PUSH_CIPHERTEXT_CHARS + 1) }] }).success, false);
  assert.equal(hostPushResultSchema.safeParse({ protocol: 'gian.remote.auth/1',
    results: [{ device_id: notification.device_id, status: 'unavailable' }] }).success, true);
  assert.equal(hostPushResultSchema.safeParse({ protocol: 'gian.remote.auth/1',
    results: [{ device_id: notification.device_id, status: 'queued' }] }).success, false);
});
