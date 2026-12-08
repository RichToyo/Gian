import { createHash } from 'node:crypto';

import type { CompiledCatalogEntryV1 } from '@gian/proxy-catalog-contract';

/**
 * Release days of one Proxy's versions. Since Catalog 1.8 the signed
 * `overview` document is the Proxy's generated version history: every
 * `## <version>` heading is followed by `First published: <ISO time> (UTC).`
 * People see that day next to the CLI version ("updated Dec 7"), because a
 * Proxy update often ships without a CLI change. Anything else in the
 * document is ignored; an older Catalog whose overview is a product page
 * yields an empty map, and the day is simply not shown.
 */
const VERSION_HEADING = /^## (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const FIRST_PUBLISHED = /^First published: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \(UTC\)\.$/;
const MAX_VERSIONS = 512;

export function parseProxyReleaseDays(markdown: string): Map<string, string> {
  const days = new Map<string, string>();
  let version: string | null = null;
  for (const raw of markdown.split('\n')) {
    const line = raw.trimEnd();
    const heading = VERSION_HEADING.exec(line);
    if (heading) {
      version = heading[1]!;
      continue;
    }
    if (line === '' || version === null) continue;
    // Only the first line under a version heading may carry its day.
    const published = FIRST_PUBLISHED.exec(line);
    const time = published ? Date.parse(published[1]!) : Number.NaN;
    if (!Number.isNaN(time) && !days.has(version)) {
      days.set(version, new Date(time).toISOString());
      if (days.size >= MAX_VERSIONS) break;
    }
    version = null;
  }
  return days;
}

/** The verified overview bytes of one Catalog entry, or null. */
export function catalogHistoryDocument(
  entry: Pick<CompiledCatalogEntryV1, 'documentation'>,
  files: ReadonlyMap<string, Buffer> | null | undefined,
): string | null {
  const ref = entry.documentation?.overview;
  if (!ref || !files) return null;
  const bytes = files.get(ref.path);
  if (!bytes || bytes.byteLength !== ref.size) return null;
  if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) return null;
  return bytes.toString('utf8');
}
