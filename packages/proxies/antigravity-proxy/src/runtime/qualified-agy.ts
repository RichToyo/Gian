import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { isAntigravityCliBinary } from './layout.js';

// Qualified macOS arm64 CLI artifact. Neither a similarly named custom
// launcher nor a self-reported ACP version suffices for these integrations.
export const QUALIFIED_AGY_SHA256 = 'fcfb9a1f8858539d5614be91dd7466becaeeb7df48ef046c6bfa13594478c905';
// The 1.5.20 distribution reports 1.5.21 in its ACP handshake. Match the
// actual peer, not the archive/generation name.
export const QUALIFIED_AGY_VERSION = '1.5.21';
export const AGY_SUBSCRIPTION_ONLY_ARGS = Object.freeze([
  '--settings',
  '{"useG1Credits":false,"allowNonWorkspaceAccess":false}',
  'acp',
  '--disable-telemetry',
  '--include-default-customizations=false',
]);

export async function isQualifiedAgyBinary(path: string | undefined): Promise<boolean> {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !path || !isAntigravityCliBinary(path))
    return false;
  try {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    return hash.digest('hex') === QUALIFIED_AGY_SHA256;
  } catch {
    return false;
  }
}
