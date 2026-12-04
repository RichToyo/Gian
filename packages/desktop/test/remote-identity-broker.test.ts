import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  RemoteIdentityBroker,
  resolveRemoteIdentityBrokerSocketPath,
} from '../src/remote-identity-broker.js';
import type { RemoteIdentitySecret, RemoteIdentityStore } from '../src/remote-identity-store.js';
import { TranslationKeyStore } from '../src/translation-key-store.js';

class MemoryStore implements RemoteIdentityStore {
  available = true;
  secret: RemoteIdentitySecret | null = null;
  isAvailable(): boolean { return this.available; }
  async load(): Promise<RemoteIdentitySecret | null> { return this.secret; }
  async save(secret: RemoteIdentitySecret): Promise<void> { this.secret = secret; }
}

test('translation key uses separate encrypted storage and is independent of Remote identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-translation-key-'));
  const path = join(directory, 'translation-key.json');
  let available = true;
  const keys = new TranslationKeyStore({
    path, encryptionAvailable: () => available,
    encrypt: value => Buffer.from(value).reverse(),
    decrypt: value => Buffer.from(value).reverse().toString(),
  });
  try {
    assert.equal(await keys.get(), null);
    await keys.set('test-api-key');
    assert.equal(await keys.get(), 'test-api-key');
    assert.doesNotMatch(await readFile(path, 'utf8'), /test-api-key/);
    available = false;
    await assert.rejects(keys.get(), /secure storage unavailable/);
    await assert.rejects(keys.set('replacement'), /secure storage unavailable/);
    available = true;
    assert.equal(await keys.get(), 'test-api-key');
    await keys.set(null);
    assert.equal(await keys.get(), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('translation key broker operations do not require a Remote identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-translation-broker-'));
  const socketPath = join(directory, 'broker.sock');
  const store = new MemoryStore();
  const translationKeyStore = new TranslationKeyStore({
    path: join(directory, 'key.json'), encryptionAvailable: () => true,
    encrypt: value => Buffer.from(value).reverse(),
    decrypt: value => Buffer.from(value).reverse().toString(),
  });
  const broker = new RemoteIdentityBroker({ socketPath, store, translationKeyStore });
  try {
    await broker.start();
    const saved = await requestBroker({ socketPath, body: { op: 'translation-key.set', key: 'test-key' } });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(saved.body, /test-key/);
    assert.equal(store.secret, null);
    const loaded = await requestBroker({ socketPath, body: { op: 'translation-key.get' } });
    assert.equal(JSON.parse(loaded.body).key, 'test-key');
    const removed = await requestBroker({ socketPath, body: { op: 'translation-key.set', key: null } });
    assert.equal(removed.status, 200);
    assert.equal(JSON.parse((await requestBroker({ socketPath, body: { op: 'translation-key.get' } })).body).key, null);
  } finally {
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('translation key lookups do not wait behind slow Remote identity operations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-translation-broker-isolation-'));
  const socketPath = join(directory, 'broker.sock');
  let releaseAccount!: () => void;
  let accountStarted!: () => void;
  const accountGate = new Promise<void>(resolve => { releaseAccount = resolve; });
  const accountRunning = new Promise<void>(resolve => { accountStarted = resolve; });
  const store = new MemoryStore();
  const translationKeyStore = new TranslationKeyStore({
    path: join(directory, 'key.json'), encryptionAvailable: () => true,
    encrypt: value => Buffer.from(value).reverse(),
    decrypt: value => Buffer.from(value).reverse().toString(),
  });
  await translationKeyStore.set('fast-key');
  const broker = new RemoteIdentityBroker({
    socketPath,
    store,
    translationKeyStore,
    githubAccountId: async () => {
      accountStarted();
      await accountGate;
      return '42';
    },
  });
  try {
    await broker.start();
    await requestBroker({ socketPath, body: { op: 'ensure' } });
    const slowAccount = requestBroker({
      socketPath,
      body: { op: 'account.get', origin: 'https://remote.example', role: 'controller' },
    });
    await accountRunning;
    const keyResponse = await requestBroker({ socketPath, body: { op: 'translation-key.get' } });
    assert.equal(keyResponse.status, 200);
    assert.equal(JSON.parse(keyResponse.body).key, 'fast-key');
    releaseAccount();
    assert.equal((await slowAccount).status, 200);
  } finally {
    releaseAccount();
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function requestBroker(options: {
  socketPath: string;
  body: unknown;
}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const body = Buffer.from(JSON.stringify(options.body));
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      socketPath: options.socketPath,
      path: '/v1/remote-identity',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
      },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
    request.write(body);
    request.end();
  });
}

test('Remote identity broker expose sign and refresh secret without returning the private key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-remote-broker-'));
  const socketPath = join(directory, 'broker.sock');
  const store = new MemoryStore();
  const broker = new RemoteIdentityBroker({ socketPath, store });
  try {
    await broker.start();
    const ensured = await requestBroker({ socketPath, body: { op: 'ensure' } });
    assert.equal(ensured.status, 200);
    const publicIdentity = JSON.parse(ensured.body) as {
      public_key: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
      fingerprint: string;
    };
    assert.equal(publicIdentity.public_key.kty, 'EC');
    const expectedFingerprint = createHash('sha256').update(JSON.stringify({
      crv: publicIdentity.public_key.crv,
      kty: publicIdentity.public_key.kty,
      x: publicIdentity.public_key.x,
      y: publicIdentity.public_key.y,
    })).digest('hex');
    assert.equal(publicIdentity.fingerprint, expectedFingerprint);
    assert.equal(JSON.stringify(store.secret).includes('"d"'), true);
    assert.equal(ensured.body.includes('"d"'), false);

    const signed = await requestBroker({
      socketPath,
      body: { op: 'sign', bytes_b64: Buffer.from('hello').toString('base64url') },
    });
    assert.equal(signed.status, 200);
    assert.ok(JSON.parse(signed.body).signature);

    const setSecret = await requestBroker({
      socketPath,
      body: { op: 'secret.set', refresh_secret: 'connector-refresh' },
    });
    assert.equal(setSecret.status, 200);
    const got = await requestBroker({ socketPath, body: { op: 'secret.get' } });
    assert.equal(JSON.parse(got.body).refresh_secret, 'connector-refresh');
  } finally {
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('broker socket path stays short and namespaced', () => {
  const path = resolveRemoteIdentityBrokerSocketPath('gian-instance');
  assert.match(path, /gian-remote-[a-f0-9]{24}\.sock$/);
});

test('broker binds account credentials to the Desktop login, keeps controller keys isolated and signs without GitHub', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-remote-account-broker-'));
  const socketPath = join(directory, 'broker.sock');
  const store = new MemoryStore();
  let accountId: string | null = '42';
  const broker = new RemoteIdentityBroker({ socketPath, store, githubAccountId: async () => accountId });
  const call = (body: unknown) => requestBroker({ socketPath, body });
  const revoked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    revoked.push(new Headers(init?.headers).get('authorization') ?? '');
    return Response.json({ ok: true });
  });
  try {
    await broker.start();
    await call({ op: 'ensure' });
    const origin = 'https://remote.example';
    const credential = { role: 'controller', serverOrigin: origin, serverFingerprint: 'a'.repeat(64),
      installationId: randomUUID(), accountId: '42', accountLogin: 'owner', token: 'fixture-opaque-token', expiresAt: Date.now() + 60_000 };
    assert.equal((await call({ op: 'account.set', origin, role: 'controller', account: credential })).status, 200);
    const firstScope = randomUUID();
    const secondScope = randomUUID();
    const [first, second] = await Promise.all([
      call({ op: 'controller.ensure', scope: firstScope }), call({ op: 'controller.ensure', scope: secondScope }),
    ]);
    assert.equal(first.status, 200); assert.equal(second.status, 200);
    assert.notEqual(JSON.parse(first.body).fingerprint, JSON.parse(second.body).fingerprint);
    assert.equal(first.body.includes('"d"'), false);
    assert.equal(Object.keys(store.secret!.controllers!).length, 2);
    assert.equal(store.secret!.accounts![origin + '#controller']!.token, credential.token);
    accountId = '99';
    assert.equal(JSON.parse((await call({ op: 'account.get', origin, role: 'controller' })).body).account, null);
    assert.equal((await call({ op: 'account.set', origin, role: 'controller', account: credential })).status, 403);
    accountId = '42';
    await broker.revokeAccountSessions();
    assert.deepEqual(revoked, ['Bearer fixture-opaque-token']);
    assert.deepEqual(store.secret!.accounts, {});
    assert.equal((await call({ op: 'controller.sign', scope: firstScope, bytes_b64: 'YWJj' })).status, 500);
    assert.equal((await call({ op: 'sign', bytes_b64: 'YWJj' })).status, 500, 'a sign-out in progress pauses the Host key');
    broker.resumeAccountSessions();
    // Without a GitHub sign-in, Remote keeps working on its device keys,
    // while account credentials stay bound to the login.
    accountId = null;
    assert.equal((await call({ op: 'controller.ensure', scope: firstScope })).status, 200);
    assert.equal((await call({ op: 'controller.sign', scope: firstScope, bytes_b64: 'YWJj' })).status, 200);
    assert.equal((await call({ op: 'sign', bytes_b64: 'YWJj' })).status, 200);
    assert.equal((await call({ op: 'account.set', origin, role: 'controller', account: credential })).status, 403);
  } finally { await broker.close(); await rm(directory, { recursive: true, force: true }); }
});
