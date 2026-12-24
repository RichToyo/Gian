import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GitHubAuthState, GitHubUserProfile } from '@gian/shared';

const API_VERSION = '2022-11-28';

interface StoredCredential {
  version: 1;
  encryptedToken: string;
  user: GitHubUserProfile;
  savedAt: string;
}

interface Credential {
  token: string;
  user: GitHubUserProfile;
}

export type GitHubBrokerOperation =
  | 'list'
  | 'tag'
  | 'latest-catalog'
  | 'catalog-asset'
  | 'release-asset';

export interface GitHubReleaseMetadataRequest {
  repository: string;
  tag?: string;
  operation?: GitHubBrokerOperation;
  asset?: string;
  ifNoneMatch?: string;
}

export interface GitHubCredentialStore {
  isAvailable(): boolean;
  load(): Promise<Credential | null>;
  save(credential: Credential): Promise<void>;
  clear(): Promise<void>;
}

interface FileCredentialStoreOptions {
  path: string;
  encryptionAvailable(): boolean;
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

export class FileGitHubCredentialStore implements GitHubCredentialStore {
  constructor(private readonly options: FileCredentialStoreOptions) {}

  isAvailable(): boolean {
    return this.options.encryptionAvailable();
  }

  async load(): Promise<Credential | null> {
    if (!this.isAvailable()) return null;
    try {
      const raw = JSON.parse(await readFile(this.options.path, 'utf8')) as unknown;
      if (!isStoredCredential(raw)) return null;
      const token = this.options.decrypt(Buffer.from(raw.encryptedToken, 'base64'));
      if (!token) return null;
      return { token, user: raw.user };
    } catch {
      return null;
    }
  }

  async save(credential: Credential): Promise<void> {
    if (!this.isAvailable()) throw new Error('secure storage unavailable');
    const payload: StoredCredential = {
      version: 1,
      encryptedToken: this.options.encrypt(credential.token).toString('base64'),
      user: credential.user,
      savedAt: new Date().toISOString(),
    };
    await mkdir(dirname(this.options.path), { recursive: true });
    const temporaryPath = `${this.options.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, this.options.path);
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.options.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

interface GitHubAuthServiceOptions {
  clientId: string | null;
  store: GitHubCredentialStore;
  assetFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/**
 * The GitHub credential an earlier build saved, and the release requests
 * that use it. v0.8.4 removed "Sign in with GitHub": no build starts the
 * device flow or signs out any more, but a stored token is kept and still
 * read here for private-repo release metadata and downloads (the Host's
 * release broker), and its user id still names the account for the remote
 * identity broker.
 */
export class GitHubAuthService {
  private readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;

  constructor(private readonly options: GitHubAuthServiceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async getState(): Promise<GitHubAuthState> {
    if (!this.options.clientId) {
      return { status: 'unavailable', reason: 'not_configured' };
    }
    if (!this.options.store.isAvailable()) {
      return { status: 'unavailable', reason: 'secure_storage_unavailable' };
    }
    const credential = await this.options.store.load();
    return credential
      ? { status: 'signed_in', user: credential.user }
      : { status: 'signed_out' };
  }

  /**
   * Perform the narrow GitHub API operation used by the managed Host without
   * disclosing the OAuth token outside Electron main. The caller supplies a
   * structured repository/tag request rather than an arbitrary URL, and
   * redirects are rejected so the Authorization header cannot cross origins.
   */
  async fetchReleaseMetadata(
    request: GitHubReleaseMetadataRequest,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (request.operation === 'latest-catalog') {
      return this.fetchLatestCatalog(request, signal);
    }
    if (request.operation === 'catalog-asset' || request.operation === 'release-asset') {
      return this.fetchCatalogAsset(request, signal);
    }
    const url = releaseMetadataUrl(request);
    const headers = new Headers({
      accept: 'application/vnd.github+json',
      'user-agent': 'Gian',
      'x-github-api-version': API_VERSION,
    });
    let authenticated = false;
    if (this.options.store.isAvailable()) {
      const credential = await this.options.store.load();
      if (credential) {
        headers.set('authorization', `Bearer ${credential.token}`);
        authenticated = true;
      }
    }
    const init: RequestInit = {
      headers,
      redirect: 'error',
      ...(signal ? { signal } : {}),
    };
    const response = await this.fetchImpl(url, init);
    if (!authenticated || response.status !== 401) return response;

    // Release metadata is public. An expired/revoked OAuth credential must
    // not block Agent updates, but the token also must not cross the retry.
    const anonymousHeaders = new Headers(headers);
    anonymousHeaders.delete('authorization');
    return this.fetchImpl(url, { ...init, headers: anonymousHeaders });
  }

  private async githubJson(
    url: string,
    signal: AbortSignal | undefined,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const headers = new Headers({
      accept: 'application/vnd.github+json',
      'user-agent': 'Gian',
      'x-github-api-version': API_VERSION,
      ...extraHeaders,
    });
    let authenticated = false;
    if (this.options.store.isAvailable()) {
      const credential = await this.options.store.load();
      if (credential) {
        headers.set('authorization', `Bearer ${credential.token}`);
        authenticated = true;
      }
    }
    const init: RequestInit = {
      headers,
      redirect: 'error',
      ...(signal ? { signal } : {}),
    };
    const response = await this.fetchImpl(url, init);
    if (!authenticated || response.status !== 401) return response;
    const anonymousHeaders = new Headers(headers);
    anonymousHeaders.delete('authorization');
    return this.fetchImpl(url, { ...init, headers: anonymousHeaders });
  }

  private async fetchLatestCatalog(
    request: GitHubReleaseMetadataRequest,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.fetchCatalogPage(request, signal, 10);
  }

  private async fetchCatalogPage(
    request: GitHubReleaseMetadataRequest,
    signal: AbortSignal | undefined,
    pageSize: 10 | 100,
  ): Promise<Response> {
    const url = releaseMetadataUrl({ repository: request.repository }, pageSize);
    const response = await this.githubJson(
      url,
      signal,
      request.ifNoneMatch ? { 'if-none-match': request.ifNoneMatch } : undefined,
    );
    if (response.status === 304) return response;
    if (!response.ok) return response;
    const parsed = await response.json() as unknown;
    if (!Array.isArray(parsed)) {
      return new Response(JSON.stringify({ error: 'invalid_release_list' }), { status: 502 });
    }
    let selected: { tag: string; sequence: number; assets: Array<{ name: string; size: number }> } | null = null;
    for (const item of parsed) {
      if (!isRecord(item) || typeof item.tag_name !== 'string') continue;
      if (item.draft === true || item.prerelease === true) continue;
      const match = /^catalog-v1\.([1-9]\d*)\.0$/.exec(item.tag_name);
      if (!match) continue;
      const sequence = Number(match[1]);
      const assets = Array.isArray(item.assets)
        ? item.assets.flatMap((asset) => {
          if (!isRecord(asset) || typeof asset.name !== 'string' || typeof asset.size !== 'number') {
            return [];
          }
          return [{ name: decodeGitHubCatalogAssetName(asset.name), size: asset.size }];
        })
        : [];
      if (!selected || sequence > selected.sequence) {
        selected = { tag: item.tag_name, sequence, assets };
      }
    }
    if (!selected && pageSize === 10 && parsed.length >= pageSize) {
      return this.fetchCatalogPage(request, signal, 100);
    }
    if (!selected) {
      return new Response(JSON.stringify({ error: 'catalog_release_not_found' }), { status: 404 });
    }
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
    const etag = response.headers.get('etag');
    if (etag) headers.set('etag', etag);
    return new Response(JSON.stringify(selected), { status: 200, headers });
  }

  private async fetchCatalogAsset(
    request: GitHubReleaseMetadataRequest,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!request.tag || !request.asset) {
      return new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 });
    }
    const assetFetch = this.options.assetFetch ?? this.fetchImpl;
    if (request.operation === 'catalog-asset' && request.tag === 'latest') {
      return fetchApprovedAsset(assetFetch,
        `https://github.com/${request.repository}/releases/latest/download/${encodeURIComponent(request.asset)}`, signal);
    }
    // Public release download URLs are deterministic, and the Catalog
    // signature / package SHA-256 checks authorize the bytes anyway. Fetching
    // them directly costs no GitHub API call: looking each one up through the
    // Releases API cost one call per file, so a fresh Catalog sync (100+
    // files) exceeded GitHub's 60 requests/hour for anonymous clients.
    const direct = await fetchApprovedAsset(
      assetFetch,
      releaseDownloadUrl(request.repository, request.tag, encodeGitHubCatalogAssetName(request.asset)),
      signal,
    );
    if (direct.status !== 404) return direct;
    await direct.body?.cancel().catch(() => undefined);
    // Not at the conventional name: resolve it through the Releases API.
    const metadata = await this.githubJson(releaseMetadataUrl({
      repository: request.repository,
      tag: request.tag,
    }), signal);
    if (!metadata.ok) return metadata;
    const parsed = await metadata.json() as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.assets)) {
      return new Response(JSON.stringify({ error: 'invalid_release' }), { status: 502 });
    }
    const wanted = encodeGitHubCatalogAssetName(request.asset);
    const asset = parsed.assets.find((entry) => (
      isRecord(entry) && (entry.name === wanted || entry.name === request.asset)
    ));
    if (!isRecord(asset) || typeof asset.browser_download_url !== 'string') {
      return new Response(JSON.stringify({ error: 'asset_not_found' }), { status: 404 });
    }
    return fetchApprovedAsset(assetFetch, asset.browser_download_url, signal);
  }
}

export function resolveGitHubOAuthClientId(options: {
  env?: NodeJS.ProcessEnv;
  isPackaged: boolean;
  resourcesPath: string;
}): string | null {
  const environmentValue = validClientId(options.env?.['GIAN_GITHUB_CLIENT_ID']);
  if (environmentValue) return environmentValue;
  if (!options.isPackaged) return null;

  try {
    const raw = JSON.parse(
      readFileSync(join(options.resourcesPath, 'runtime', 'github-auth.json'), 'utf8'),
    ) as { clientId?: unknown };
    return validClientId(raw.clientId);
  } catch {
    return null;
  }
}

function validClientId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{8,200}$/.test(trimmed) ? trimmed : null;
}

function releaseMetadataUrl(request: GitHubReleaseMetadataRequest, pageSize = 100): string {
  if (!isGitHubRepository(request.repository)) {
    throw new Error('invalid GitHub release repository');
  }
  const repository = request.repository
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
  if (request.tag === undefined) {
    return `https://api.github.com/repos/${repository}/releases?per_page=${pageSize}`;
  }
  if (
    request.tag.length === 0
    || request.tag.length > 255
    || /[\u0000-\u001f\u007f]/.test(request.tag)
  ) {
    throw new Error('invalid GitHub release tag');
  }
  return `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(request.tag)}`;
}

/** `https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>`. */
function releaseDownloadUrl(repository: string, tag: string, asset: string): string {
  // Validates the repository and tag exactly as the API path does.
  releaseMetadataUrl({ repository, tag });
  const path = repository.split('/').map(segment => encodeURIComponent(segment)).join('/');
  return `https://github.com/${path}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
}

const APPROVED_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function encodeGitHubCatalogAssetName(path: string): string {
  return path.replaceAll('/', '__');
}

export function decodeGitHubCatalogAssetName(name: string): string {
  return name.replaceAll('__', '/');
}

export function isApprovedAssetUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.username === ''
      && url.password === ''
      && url.port === ''
      && APPROVED_ASSET_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

async function fetchApprovedAsset(
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  url: string,
  signal?: AbortSignal,
): Promise<Response> {
  if (!isApprovedAssetUrl(url)) {
    return new Response(JSON.stringify({ error: 'redirect_not_allowed' }), { status: 502 });
  }
  // Electron net.fetch cancels a 30x response when redirect='manual' instead
  // of exposing Location. The dedicated asset session checks every hop without
  // Authorization; Catalog signatures and package SHA-256 checks remain the
  // execution authority for the returned bytes.
  return fetchImpl(url, {
    redirect: 'follow',
    credentials: 'omit',
    ...(signal ? { signal } : {}),
    headers: {
      accept: 'application/octet-stream',
      'user-agent': 'Gian',
    },
  });
}

function isGitHubRepository(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  const segments = value.split('/');
  return segments.length === 2
    && segments.every(segment => (
      segment.length > 0
      && segment.length <= 100
      && /^[A-Za-z0-9_.-]+$/.test(segment)
      && segment !== '.'
      && segment !== '..'
    ));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isGitHubUserProfile(value: unknown): value is GitHubUserProfile {
  return isRecord(value)
    && typeof value.id === 'number'
    && typeof value.login === 'string'
    && (typeof value.name === 'string' || value.name === null)
    && typeof value.avatarUrl === 'string'
    && typeof value.profileUrl === 'string';
}

function isStoredCredential(value: unknown): value is StoredCredential {
  return isRecord(value)
    && value.version === 1
    && typeof value.encryptedToken === 'string'
    && typeof value.savedAt === 'string'
    && isGitHubUserProfile(value.user);
}
