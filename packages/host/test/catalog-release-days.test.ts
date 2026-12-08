// Integrations show their CLI version and the day their Proxy was published
// ("Kimi Code 2.8.1 · updated Dec 7"); the day comes from the signed history.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CatalogIndexV1 } from '@gian/proxy-catalog-contract';

import { CatalogService } from '../src/catalog/service.js';
import { parseProxyReleaseDays } from '../src/catalog/release-history.js';
import type { CatalogSnapshot } from '../src/catalog/types.js';
import { catalogUpdateInboxObserver, integrationUpdateSummary } from '../src/inbox/catalog-update-producer.js';
import { InboxService } from '../src/inbox/service.js';
import { openDatabase } from '../src/storage/db.js';
import type { InstalledPackageView } from '../src/plugin-store/types.js';

// The shape `catalog/proxy-information/validate.mjs --render` publishes.
const HISTORY = [
  '# Kimi Code: Version history',
  '',
  'Release combination snapshot: Proxy **0.5.4**, Runtime **2.8.1**.',
  '',
  '## 0.5.4',
  '',
  'First published: 2026-12-07T12:00:00Z (UTC).',
  '',
  '- [RichToyo/Gian-Proxies distribution](https://example.test/0.5.4): 2026-12-07T12:00:00Z.',
  '- CLI: 2.8.1 (Manifest compatibility declaration, not local installation state).',
  '',
  '### Changed',
  '',
  '- Give bots Gian tools.',
  '',
  '## 0.5.3',
  '',
  'First published: 2026-12-02T12:00:00Z (UTC).',
  '',
  '- CLI: 2.8.1 (Manifest compatibility declaration, not local installation state).',
  '',
  '## Withdrawn versions',
  '',
  '- 0.4.0: withdrawn on 2026-01-01; not installable.',
  '',
].join('\n');

test('reads each Proxy version\'s first publication day from the history', () => {
  const days = parseProxyReleaseDays(HISTORY);
  assert.deepEqual([...days], [
    ['0.5.4', '2026-12-07T12:00:00.000Z'],
    ['0.5.3', '2026-12-02T12:00:00.000Z'],
  ]);
  // Windows line endings are fine; a day that is not the first line under its
  // heading, an invalid time, or a product page instead of a history is not.
  assert.equal(parseProxyReleaseDays(HISTORY.replaceAll('\n', '\r\n')).get('0.5.4'), '2026-12-07T12:00:00.000Z');
  assert.equal(parseProxyReleaseDays('## 1.0.0\n\nSome text.\n\nFirst published: 2026-12-07T12:00:00Z (UTC).\n').size, 0);
  assert.equal(parseProxyReleaseDays('## 1.0.0\n\nFirst published: 2026-13-45T99:00:00Z (UTC).\n').size, 0);
  assert.equal(parseProxyReleaseDays('# Kimi Code\n\nKimi Code is Gian\'s Moonshot executor.\n').size, 0);
});

test('an update reads as its CLI version and day, never the Proxy version', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const base = { pluginId: 'kimi', displayName: 'Kimi Code', phase: 'available' as const };
  assert.equal(
    integrationUpdateSummary({ ...base, runtimeVersion: '2.8.1', releasedAt: '2026-12-07T12:00:00Z' }, now),
    'Update available: Kimi Code 2.8.1 · updated Dec 7.',
  );
  assert.equal(
    integrationUpdateSummary({ ...base, phase: 'failed', runtimeVersion: '2.8.1', releasedAt: null }, now),
    'Update failed validation: Kimi Code 2.8.1.',
  );
  assert.equal(
    integrationUpdateSummary({ ...base, displayName: ' ', runtimeVersion: null, releasedAt: '2025-12-07T12:00:00Z' }, now),
    'Update available: kimi · updated Dec 7, 2025.',
  );
});

function kimiEntry(overview: Buffer, latest: string, managedCli: string | null) {
  return {
    pluginId: 'kimi',
    displayName: 'Kimi Code',
    tagline: 'Moonshot Kimi Code sessions in Gian.',
    featuredOrder: 30,
    documentation: {
      overview: {
        path: 'docs/kimi/overview.md',
        sha256: createHash('sha256').update(overview).digest('hex'),
        size: overview.byteLength,
      },
    },
    branding: {},
    stable: {
      pluginVersion: latest,
      protocolRange: '>=2.0 <2.3',
      processScope: 'shared',
      runtime: { kind: 'none' },
      manifest: { url: 'https://github.com/RichLogic/Gian/releases/download/p/m.json', sha256: 'a'.repeat(64), size: 1 },
      artifacts: {
        'darwin-arm64': { url: 'https://github.com/RichLogic/Gian/releases/download/p/a.tgz', sha256: 'b'.repeat(64), size: 1 },
      },
      ...(managedCli ? { combination: { runtime: { kind: 'native-binary', runtimeId: 'kimi', version: managedCli } } } : {}),
    },
  };
}

function installedKimi(version: string): InstalledPackageView {
  return { pluginId: 'kimi', currentVersion: version, currentPointer: 'valid',
    versions: [{ version, state: 'valid', receipt: null }] } as InstalledPackageView;
}

function kimiService(managedCli: string | null) {
  const overview = Buffer.from(HISTORY);
  const generation = (files: Map<string, Buffer>): CatalogSnapshot => ({
    index: { schemaVersion: 1, sourceId: 'gian-official', sequence: 81, issuedAt: '2026-12-07T13:00:00Z',
      plugins: [kimiEntry(overview, '0.5.4', managedCli)] } as unknown as CatalogIndexV1,
    sequence: 81,
    files,
    state: 'ready',
    etag: null,
    error: null,
  });
  let snapshot = generation(new Map([['docs/kimi/overview.md', overview]]));
  const service = new CatalogService({
    store: { snapshot: () => snapshot },
    plugins: { listInstalled: async () => [installedKimi('0.5.3')], currentLaunch: async () => null },
    policy: { sourceId: 'gian-official', repository: 'RichLogic/Gian-Proxies',
      artifactRepositories: [], pinnedPublicKeys: {} },
    hostVersions: ['2.0', '2.1', '2.2'],
    platform: 'darwin-arm64',
  } as never);
  return { service, setFiles(next: Map<string, Buffer>) { snapshot = generation(next); } };
}

test('the Catalog projection carries both release days and the latest CLI version', async () => {
  const { service, setFiles } = kimiService('2.8.1');
  const [item] = (await service.list()).items;
  assert.deepEqual(item!.installation, {
    state: 'installed',
    installedVersion: '0.5.3',
    latestVersion: '0.5.4',
    updateAvailable: true,
    source: null,
    installedReleasedAt: '2026-12-02T12:00:00.000Z',
    latestReleasedAt: '2026-12-07T12:00:00.000Z',
    latestRuntimeVersion: '2.8.1',
  });

  // A history that does not match its signed digest is not read.
  setFiles(new Map([['docs/kimi/overview.md', Buffer.from(HISTORY.replace('2026-12-07', '2026-12-09'))]]));
  const [tampered] = (await service.list()).items;
  assert.equal(tampered!.installation.installedReleasedAt, null);
  assert.equal(tampered!.installation.latestReleasedAt, null);
  assert.equal(tampered!.installation.latestRuntimeVersion, '2.8.1');
});

test('an Integration update in the Inbox names its day, not the Proxy version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-catalog-release-days-'));
  const db = openDatabase(dir);
  try {
    // A Proxy without a managed CLI updates through update_proxy.
    const { service } = kimiService(null);
    const inbox = new InboxService(db, { broadcast() {} });
    service.setInboxObserver(catalogUpdateInboxObserver(db, inbox));
    await service.list();
    await service.settleInboxObservation();
    const stored = db.prepare("SELECT summary FROM inbox_items WHERE source_key = 'product.update:integration:kimi'")
      .get() as { summary: string };
    assert.match(stored.summary, /^Update available: Kimi Code · updated Dec 7(, 2026)?\.$/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
