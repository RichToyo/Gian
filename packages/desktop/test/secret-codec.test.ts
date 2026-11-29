import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileGitHubCredentialStore } from '../src/github-auth.js';
import { FileRemoteIdentityStore } from '../src/remote-identity-store.js';
import {
  KEYCHAIN_LEGACY_SUFFIX,
  fileOnlySecretCodec,
  isFileOnlySecret,
  migrateKeychainSecretFiles,
  type SecretCodec,
} from '../src/secret-codec.js';
import { TranslationKeyStore } from '../src/translation-key-store.js';

/** Stands in for safeStorage: counts every Keychain use. */
function fakeKeychain(options: { deny?: boolean } = {}) {
  const uses = { available: 0, encrypt: 0, decrypt: 0 };
  const codec: SecretCodec = {
    encryptionAvailable: () => { uses.available += 1; return true; },
    encrypt: value => { uses.encrypt += 1; return Buffer.from(`v10${[...value].reverse().join('')}`, 'utf8'); },
    decrypt: value => {
      uses.decrypt += 1;
      if (options.deny) throw new Error('User interaction is not allowed.');
      return [...value.toString('utf8').slice(3)].reverse().join('');
    },
  };
  return { codec, uses };
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'gian-secret-codec-'));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const identity = { identity: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' }, refreshSecret: 'refresh' };

test('the GianDev codec round-trips without the Keychain and rejects Keychain-encrypted bytes', () => {
  const codec = fileOnlySecretCodec();
  assert.equal(codec.encryptionAvailable(), true);
  const stored = codec.encrypt('secret ✓');
  assert.ok(isFileOnlySecret(stored));
  assert.equal(codec.decrypt(stored), 'secret ✓');
  assert.throws(() => codec.decrypt(Buffer.from('v10ciphertext')), /Keychain/);
});

test('every credential store works on the GianDev codec and keeps its file private', async () => {
  await withDir(async dir => {
    const codec = fileOnlySecretCodec();
    const remote = new FileRemoteIdentityStore({ path: join(dir, 'remote-identity.json'), ...codec });
    await remote.save(identity);
    assert.deepEqual(await remote.load(), identity);

    const translation = new TranslationKeyStore({ path: join(dir, 'translation-key.json'), ...codec });
    await translation.set('sk-translation');
    assert.equal(await translation.get(), 'sk-translation');

    const github = new FileGitHubCredentialStore({ path: join(dir, 'github-auth.json'), ...codec });
    const user = { id: 7, login: 'octo', name: null, avatarUrl: 'https://example.invalid/a.png', profileUrl: 'https://example.invalid/octo' };
    await github.save({ token: 'gho_token', user } as never);
    assert.equal((await github.load())?.token, 'gho_token');

    for (const name of ['remote-identity.json', 'translation-key.json', 'github-auth.json']) {
      assert.equal((await stat(join(dir, name))).mode & 0o777, 0o600, name);
    }
  });
});

test('migration moves an older GianDev\'s Keychain credentials into private files once', async () => {
  await withDir(async dir => {
    const keychain = fakeKeychain();
    const fileOnly = fileOnlySecretCodec();
    // What an older GianDev wrote with safeStorage.
    await new FileRemoteIdentityStore({ path: join(dir, 'remote-identity.json'), ...keychain.codec }).save(identity);
    await new TranslationKeyStore({ path: join(dir, 'translation-key.json'), ...keychain.codec }).set('sk-old');
    const user = { id: 7, login: 'octo', name: null, avatarUrl: 'https://example.invalid/a.png', profileUrl: 'https://example.invalid/octo' };
    await new FileGitHubCredentialStore({ path: join(dir, 'github-auth.json'), ...keychain.codec })
      .save({ token: 'gho_old', user } as never);
    const files = [
      { path: join(dir, 'remote-identity.json'), field: 'encrypted' },
      { path: join(dir, 'translation-key.json'), field: 'encrypted' },
      { path: join(dir, 'github-auth.json'), field: 'encryptedToken' },
      { path: join(dir, 'missing.json'), field: 'encrypted' },
    ];

    const first = await migrateKeychainSecretFiles({ files, keychain: keychain.codec, fileOnly });
    assert.deepEqual(first, { migrated: files.slice(0, 3).map(file => file.path), setAside: [] });
    assert.equal(keychain.uses.decrypt, 3);

    assert.deepEqual(await new FileRemoteIdentityStore({ path: files[0]!.path, ...fileOnly }).load(), identity);
    assert.equal(await new TranslationKeyStore({ path: files[1]!.path, ...fileOnly }).get(), 'sk-old');
    const github = JSON.parse(await readFile(files[2]!.path, 'utf8')) as { user: unknown };
    assert.deepEqual(github.user, user, 'fields beside the secret are kept');
    assert.equal((await new FileGitHubCredentialStore({ path: files[2]!.path, ...fileOnly }).load())?.token, 'gho_old');
    assert.equal((await stat(files[0]!.path)).mode & 0o777, 0o600);

    // Later launches never touch the Keychain again.
    const before = { ...keychain.uses };
    const second = await migrateKeychainSecretFiles({ files, keychain: keychain.codec, fileOnly });
    assert.deepEqual(second, { migrated: [], setAside: [] });
    assert.deepEqual(keychain.uses, before);
  });
});

test('a folder without old credentials never touches the Keychain', async () => {
  await withDir(async dir => {
    const keychain = fakeKeychain();
    await writeFile(join(dir, 'broken.json'), '{not json');
    const result = await migrateKeychainSecretFiles({
      files: [
        { path: join(dir, 'remote-identity.json'), field: 'encrypted' },
        { path: join(dir, 'broken.json'), field: 'encrypted' },
      ],
      keychain: keychain.codec,
      fileOnly: fileOnlySecretCodec(),
    });
    assert.deepEqual(result, { migrated: [], setAside: [] });
    assert.deepEqual(keychain.uses, { available: 0, encrypt: 0, decrypt: 0 });
  });
});

test('a denied Keychain prompt sets the old file aside instead of asking on every launch', async () => {
  await withDir(async dir => {
    const writer = fakeKeychain();
    const path = join(dir, 'remote-identity.json');
    await new FileRemoteIdentityStore({ path, ...writer.codec }).save(identity);
    const denied = fakeKeychain({ deny: true });
    const fileOnly = fileOnlySecretCodec();

    const result = await migrateKeychainSecretFiles({ files: [{ path, field: 'encrypted' }], keychain: denied.codec, fileOnly });
    assert.deepEqual(result, { migrated: [], setAside: [path] });
    assert.equal(await new FileRemoteIdentityStore({ path, ...fileOnly }).load(), null);
    assert.ok((await stat(`${path}${KEYCHAIN_LEGACY_SUFFIX}`)).isFile(), 'the old file is kept beside');

    await migrateKeychainSecretFiles({ files: [{ path, field: 'encrypted' }], keychain: denied.codec, fileOnly });
    assert.equal(denied.uses.decrypt, 1);
  });
});
