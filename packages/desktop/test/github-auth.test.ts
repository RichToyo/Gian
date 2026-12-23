import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { GitHubUserProfile } from '@gian/shared';
import {
  FileGitHubCredentialStore,
  GitHubAuthService,
  resolveGitHubOAuthClientId,
  type GitHubCredentialStore,
} from '../src/github-auth.js';

const user: GitHubUserProfile = {
  id: 42,
  login: 'octocat',
  name: 'The Octocat',
  avatarUrl: 'https://avatars.githubusercontent.com/u/42',
  profileUrl: 'https://github.com/octocat',
};

function memoryStore(): GitHubCredentialStore & { saved: { token: string; user: GitHubUserProfile } | null } {
  return {
    saved: null,
    isAvailable: () => true,
    async load() {
      return this.saved;
    },
    async save(credential) {
      this.saved = credential;
    },
    async clear() {
      this.saved = null;
    },
  };
}

test('device flow requests no OAuth scopes and returns only public profile data', async () => {
  const store = memoryStore();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let tokenPolls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/login/device/code')) {
      return Response.json({
        device_code: 'device-secret',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (url.endsWith('/login/oauth/access_token')) {
      tokenPolls += 1;
      return tokenPolls === 1
        ? Response.json({ error: 'authorization_pending' })
        : Response.json({ access_token: 'access-secret', token_type: 'bearer', scope: '' });
    }
    if (url.endsWith('/user')) {
      return Response.json({
        id: user.id,
        login: user.login,
        name: user.name,
        avatar_url: user.avatarUrl,
        html_url: user.profileUrl,
      });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  }) as typeof fetch;
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store,
    fetch: fetchImpl,
    now: () => 1_000,
    sleep: async () => {},
  });

  const started = await service.start();
  assert.deepEqual(started, {
    ok: true,
    authorization: {
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: new Date(901_000).toISOString(),
    },
  });
  const deviceBody = new URLSearchParams(String(calls[0]?.init?.body));
  assert.deepEqual([...deviceBody.keys()], ['client_id']);
  assert.equal(deviceBody.get('scope'), null);

  assert.deepEqual(await service.finish(), { ok: true, user });
  assert.deepEqual(store.saved, { token: 'access-secret', user });
  assert.deepEqual(await service.getState(), { status: 'signed_in', user });
  const userRequest = calls.find(call => call.url.endsWith('/user'));
  assert.equal(new Headers(userRequest?.init?.headers).get('authorization'), 'Bearer access-secret');
});

test('device flow exposes denial without persisting a token', async () => {
  const store = memoryStore();
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    return url.endsWith('/login/device/code')
      ? Response.json({
          device_code: 'device-secret',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        })
      : Response.json({ error: 'access_denied' });
  }) as typeof fetch;
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store,
    fetch: fetchImpl,
    now: () => 1_000,
    sleep: async () => {},
  });

  assert.equal((await service.start()).ok, true);
  assert.deepEqual(await service.finish(), { ok: false, error: 'denied' });
  assert.equal(store.saved, null);
});

test('credential file contains encrypted bytes rather than the GitHub token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gian-github-auth-'));
  const path = join(directory, 'github-auth.json');
  const store = new FileGitHubCredentialStore({
    path,
    encryptionAvailable: () => true,
    encrypt: value => Buffer.from([...value].reverse().join('')),
    decrypt: value => [...value.toString()].reverse().join(''),
  });
  try {
    await store.save({ token: 'access-secret', user });
    const raw = await readFile(path, 'utf8');
    assert.equal(raw.includes('access-secret'), false);
    assert.deepEqual(await store.load(), { token: 'access-secret', user });
    await store.clear();
    assert.equal(await store.load(), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('release metadata requests use the signed-in credential only for exact GitHub API URLs', async () => {
  const token = 'github-token-sentinel';
  const store = memoryStore();
  store.saved = { token, user };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store,
    fetch: fetchImpl,
  });

  await service.fetchReleaseMetadata({ repository: 'RichLogic/Gian' });
  await service.fetchReleaseMetadata({
    repository: 'RichLogic/Gian',
    tag: 'proxy/codex v0.4.2',
  });

  assert.deepEqual(calls.map(call => call.url), [
    'https://api.github.com/repos/RichLogic/Gian/releases?per_page=100',
    'https://api.github.com/repos/RichLogic/Gian/releases/tags/proxy%2Fcodex%20v0.4.2',
  ]);
  for (const call of calls) {
    const headers = new Headers(call.init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${token}`);
    assert.equal(headers.get('accept'), 'application/vnd.github+json');
    assert.equal(headers.get('user-agent'), 'Gian');
    assert.equal(headers.get('x-github-api-version'), '2022-11-28');
    assert.equal(call.init?.redirect, 'error');
  }

  await service.signOut();
  assert.deepEqual(await service.getState(), { status: 'signed_out' });
  await service.fetchReleaseMetadata({ repository: 'RichLogic/Gian' });
  assert.equal(new Headers(calls[2]?.init?.headers).get('authorization'), null);
  assert.equal(calls[2]?.init?.redirect, 'error');
});

test('release metadata retries anonymously after an expired credential returns 401', async () => {
  const token = 'expired-github-token-sentinel';
  const store = memoryStore();
  store.saved = { token, user };
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store,
    fetch: (async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
      });
      return calls.length === 1
        ? Response.json({ message: 'Bad credentials' }, { status: 401 })
        : Response.json([{ tag_name: 'proxy-claude-v0.2.3' }]);
    }) as typeof fetch,
  });

  const response = await service.fetchReleaseMetadata({ repository: 'RichLogic/Gian' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [
    {
      url: 'https://api.github.com/repos/RichLogic/Gian/releases?per_page=100',
      authorization: `Bearer ${token}`,
    },
    {
      url: 'https://api.github.com/repos/RichLogic/Gian/releases?per_page=100',
      authorization: null,
    },
  ]);
});

test('release metadata rejects arbitrary repositories and unsafe tags before fetching', async () => {
  const calls: string[] = [];
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store: memoryStore(),
    fetch: (async input => {
      calls.push(String(input));
      return Response.json({ ok: true });
    }) as typeof fetch,
  });

  for (const repository of [
    '',
    'RichLogic',
    'RichLogic/Gian/releases',
    'RichLogic/..',
    'https://api.github.com/repos/RichLogic/Gian',
    'RichLogic/Gian?per_page=1',
  ]) {
    await assert.rejects(
      service.fetchReleaseMetadata({ repository }),
      /invalid GitHub release repository/,
    );
  }
  for (const tag of ['', 'bad\ntag', 'x'.repeat(256)]) {
    await assert.rejects(
      service.fetchReleaseMetadata({ repository: 'RichLogic/Gian', tag }),
      /invalid GitHub release tag/,
    );
  }

  assert.deepEqual(calls, []);
});

test('OAuth client id resolves from development env or packaged runtime config', async () => {
  assert.equal(resolveGitHubOAuthClientId({
    env: { GIAN_GITHUB_CLIENT_ID: ' Ov23liFromEnv ' },
    isPackaged: false,
    resourcesPath: '/unused',
  }), 'Ov23liFromEnv');

  const directory = await mkdtemp(join(tmpdir(), 'gian-github-config-'));
  try {
    await mkdir(join(directory, 'runtime'));
    await writeFile(
      join(directory, 'runtime', 'github-auth.json'),
      JSON.stringify({ clientId: 'Ov23liPackagedClient' }),
    );
    assert.equal(resolveGitHubOAuthClientId({
      env: {},
      isPackaged: true,
      resourcesPath: directory,
    }), 'Ov23liPackagedClient');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('latest Catalog lookup selects the highest catalog-v1 sequence and honors 304', async () => {
  const calls: Array<{ url: string; ifNoneMatch: string | null }> = [];
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store: memoryStore(),
    fetch: (async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        ifNoneMatch: new Headers(init?.headers).get('if-none-match'),
      });
      if (new Headers(init?.headers).get('if-none-match') === '"seq-3"') {
        return new Response(null, { status: 304, headers: { etag: '"seq-3"' } });
      }
      return Response.json([
        { tag_name: 'catalog-v1.1.0', assets: [] },
        { tag_name: 'unrelated-v9.0.0', assets: [] },
        { tag_name: 'proxy-kimi-v0.3.2', assets: [] },
        { tag_name: 'catalog-v1.99.0', draft: true, assets: [] },
        { tag_name: 'catalog-v1.98.0', prerelease: true, assets: [] },
        {
          tag_name: 'catalog-v1.3.0',
          assets: [{ name: 'catalog-v1.json', size: 10 }],
        },
      ], { headers: { etag: '"seq-3"' } });
    }) as typeof fetch,
  });

  const latest = await service.fetchReleaseMetadata({
    repository: 'RichLogic/Gian-Proxies',
    operation: 'latest-catalog',
  });
  assert.equal(latest.status, 200);
  assert.deepEqual(await latest.json(), {
    tag: 'catalog-v1.3.0',
    sequence: 3,
    assets: [{ name: 'catalog-v1.json', size: 10 }],
  });

  const cached = await service.fetchReleaseMetadata({
    repository: 'RichLogic/Gian-Proxies',
    operation: 'latest-catalog',
    ifNoneMatch: '"seq-3"',
  });
  assert.equal(cached.status, 304);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.url === 'https://api.github.com/repos/RichLogic/Gian-Proxies/releases?per_page=10'));
});

test('catalog discovery widens the page only when recent releases contain no catalog', async () => {
  const sizes: string[] = [];
  const service = new GitHubAuthService({
    clientId: null,
    store: memoryStore(),
    fetch: (async input => {
      sizes.push(new URL(String(input)).searchParams.get('per_page')!);
      return Response.json(sizes.length === 1
        ? Array(10).fill({ tag_name: 'proxy-only' })
        : [{ tag_name: 'catalog-v1.7.0', assets: [] }]);
    }) as typeof fetch,
  });
  const response = await service.fetchReleaseMetadata({ repository: 'RichToyo/Gian-Proxies', operation: 'latest-catalog' });
  assert.equal(response.status, 200);
  assert.deepEqual(sizes, ['10', '100']);
});

test('catalog asset download refuses unapproved redirects and never forwards Authorization', async () => {
  const headers: Array<string | null> = [];
  const store = memoryStore();
  store.saved = { token: 'github-token-sentinel', user };
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store,
    fetch: (async (input, init) => {
      const url = String(input);
      headers.push(new Headers(init?.headers).get('authorization'));
      // Not at the conventional download name: the API lookup decides.
      if (url.startsWith('https://github.com/')) return new Response('missing', { status: 404 });
      if (url.includes('/releases/tags/')) {
        return Response.json({
          tag_name: 'catalog-v1.1.0',
          assets: [{
            name: 'catalog-v1.json',
            browser_download_url: 'https://evil.example/catalog-v1.json',
          }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch,
  });

  const response = await service.fetchReleaseMetadata({
    repository: 'RichLogic/Gian-Proxy-Catalog',
    operation: 'catalog-asset',
    tag: 'catalog-v1.1.0',
    asset: 'catalog-v1.json',
  });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'redirect_not_allowed' });
  // The direct download never carries Authorization; the API lookup does.
  assert.deepEqual(headers, [null, `Bearer github-token-sentinel`]);
});

test('catalog asset download goes straight to the release URL without a GitHub API call', async () => {
  const calls: Array<{ url: string; authorization: string | null; redirect?: RequestRedirect }> = [];
  const store = memoryStore();
  store.saved = { token: 'github-token-sentinel', user };
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store,
    fetch: (async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        authorization: new Headers(init?.headers).get('authorization'),
        redirect: init?.redirect,
      });
      if (url.includes('/releases/tags/')) {
        return Response.json({
          tag_name: 'catalog-v1.2.0',
          assets: [{
            name: 'catalog-assets-v1.json',
            browser_download_url: 'https://github.com/RichLogic/Gian-Proxy-Catalog/releases/download/catalog-v1.2.0/catalog-assets-v1.json',
          }],
        });
      }
      return new Response('signed Catalog asset');
    }) as typeof fetch,
  });

  const response = await service.fetchReleaseMetadata({
    repository: 'RichLogic/Gian-Proxy-Catalog',
    operation: 'catalog-asset',
    tag: 'catalog-v1.2.0',
    asset: 'catalog-assets-v1.json',
  });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'signed Catalog asset');
  assert.deepEqual(calls, [
    {
      url: 'https://github.com/RichLogic/Gian-Proxy-Catalog/releases/download/catalog-v1.2.0/catalog-assets-v1.json',
      authorization: null,
      redirect: 'follow',
    },
  ]);
});

test('catalog bundle files keep their encoded release names on the direct URL', async () => {
  const urls: string[] = [];
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store: memoryStore(),
    fetch: (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response('bytes');
    }) as typeof fetch,
  });
  const response = await service.fetchReleaseMetadata({
    repository: 'RichToyo/Gian-Proxies',
    operation: 'catalog-asset',
    tag: 'catalog-v1.76.0',
    asset: 'docs/claude/tutorial.md',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(urls, [
    'https://github.com/RichToyo/Gian-Proxies/releases/download/catalog-v1.76.0/docs__claude__tutorial.md',
  ]);
});

test('a missing conventional download falls back to the Releases API lookup', async () => {
  const urls: string[] = [];
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store: memoryStore(),
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/catalog-v1.json') && url.includes('/releases/download/')) return new Response('', { status: 404 });
      if (url.includes('/releases/tags/')) {
        return Response.json({ tag_name: 'catalog-v1.3.0', assets: [{
          name: 'catalog-v1.json',
          browser_download_url: 'https://release-assets.githubusercontent.com/github-production-release-asset/1/catalog-v1.json',
        }] });
      }
      return new Response('resolved bytes');
    }) as typeof fetch,
  });
  const response = await service.fetchReleaseMetadata({
    repository: 'RichLogic/Gian-Proxy-Catalog',
    operation: 'catalog-asset',
    tag: 'catalog-v1.3.0',
    asset: 'catalog-v1.json',
  });
  assert.equal(await response.text(), 'resolved bytes');
  assert.deepEqual(urls, [
    'https://github.com/RichLogic/Gian-Proxy-Catalog/releases/download/catalog-v1.3.0/catalog-v1.json',
    'https://api.github.com/repos/RichLogic/Gian-Proxy-Catalog/releases/tags/catalog-v1.3.0',
    'https://release-assets.githubusercontent.com/github-production-release-asset/1/catalog-v1.json',
  ]);
});

test('latest catalog probes return 404 without REST lookup or authorization', async () => {
  const service = new GitHubAuthService({
    clientId: 'Ov23liExampleClient',
    store: memoryStore(),
    fetch: async () => { throw new Error('unexpected REST call'); },
    assetFetch: async (url, init) => {
      assert.equal(url, 'https://github.com/RichToyo/Gian-Proxies/releases/latest/download/catalog.json');
      assert.equal(init?.redirect, 'follow');
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      return new Response(null, { status: 404 });
    },
  });
  const response = await service.fetchReleaseMetadata({
    repository: 'RichToyo/Gian-Proxies', operation: 'catalog-asset', tag: 'latest', asset: 'catalog.json',
  });
  assert.equal(response.status, 404);
});
