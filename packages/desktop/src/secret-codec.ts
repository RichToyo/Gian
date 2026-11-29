import { randomUUID } from 'node:crypto';
import { chmod, readFile, rename, unlink, writeFile } from 'node:fs/promises';

/** How a credential file protects its secret at rest. Every credential store
 *  (Remote identity, translation key, GitHub sign-in) takes one. */
export interface SecretCodec {
  encryptionAvailable(): boolean;
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

const FILE_ONLY_PREFIX = 'gian-file-only:v1:';

/**
 * GianDev keeps secrets only in its own credential files, which every store
 * writes readable by this account alone (0600), and never uses the macOS
 * Keychain. GianDev packages are ad-hoc signed, so macOS sees each new build
 * as a different app and asks for the login password again; automated test
 * instances cannot answer that prompt at all. Production Gian is signed with
 * a stable Developer ID and keeps Keychain-backed encryption.
 */
export function fileOnlySecretCodec(): SecretCodec {
  return {
    encryptionAvailable: () => true,
    encrypt: value => Buffer.from(`${FILE_ONLY_PREFIX}${value}`, 'utf8'),
    decrypt: value => {
      if (!isFileOnlySecret(value)) throw new Error('This credential was saved with Keychain encryption.');
      return value.subarray(FILE_ONLY_PREFIX.length).toString('utf8');
    },
  };
}

export function isFileOnlySecret(value: Buffer): boolean {
  return value.subarray(0, FILE_ONLY_PREFIX.length).toString('utf8') === FILE_ONLY_PREFIX;
}

/** One credential file and the JSON field holding its base64 secret. */
export interface SecretFile {
  path: string;
  field: string;
}

export interface SecretMigrationResult {
  migrated: string[];
  /** Files the Keychain would not open; kept beside as `<file>.keychain-legacy`. */
  setAside: string[];
}

export const KEYCHAIN_LEGACY_SUFFIX = '.keychain-legacy';

/**
 * Converts credential files an older GianDev saved with Keychain encryption.
 * The Keychain is touched only when such a file exists, so this is the last
 * prompt a data folder ever shows. A file the Keychain will not open (the
 * prompt was denied) is set aside rather than retried on every launch;
 * GianDev then starts without that credential.
 */
export async function migrateKeychainSecretFiles(options: {
  files: readonly SecretFile[];
  keychain: SecretCodec;
  fileOnly: SecretCodec;
  log?: (message: string) => void;
}): Promise<SecretMigrationResult> {
  const result: SecretMigrationResult = { migrated: [], setAside: [] };
  for (const file of options.files) {
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(await readFile(file.path, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      payload = parsed as Record<string, unknown>;
    } catch {
      // Missing or malformed: the store itself handles it, without the Keychain.
      continue;
    }
    const stored = payload[file.field];
    if (typeof stored !== 'string') continue;
    const bytes = Buffer.from(stored, 'base64');
    if (isFileOnlySecret(bytes)) continue;
    let secret: string;
    try {
      if (!options.keychain.encryptionAvailable()) throw new Error('Keychain encryption is unavailable.');
      secret = options.keychain.decrypt(bytes);
    } catch (error) {
      await rename(file.path, `${file.path}${KEYCHAIN_LEGACY_SUFFIX}`);
      result.setAside.push(file.path);
      options.log?.(`set aside ${file.path}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    payload[file.field] = options.fileOnly.encrypt(secret).toString('base64');
    await writePrivateFile(file.path, `${JSON.stringify(payload)}\n`);
    result.migrated.push(file.path);
    options.log?.(`moved ${file.path} off the Keychain`);
  }
  return result;
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
