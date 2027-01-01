// Builds packages/desktop/native/ into one Node-API addon with the system's
// compiler and the headers that come with Node: nothing to download.
// Called by prepare-go-desktop-runtime.mjs; alone: node build-desktop-haptics.mjs <out>
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const native = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'desktop', 'native');
const sources = ['haptics.m', 'first-press.m'].map(name => join(native, name));

/** Where this Node keeps `node_api.h`. */
export const nodeHeaders = (execPath = process.execPath) => resolve(dirname(execPath), '..', 'include', 'node');

export function buildHaptics(out) {
  const headers = nodeHeaders();
  if (!existsSync(join(headers, 'node_api.h'))) throw new Error(`Node headers are missing: ${headers}`);
  execFileSync('/usr/bin/clang', [
    '-bundle', '-arch', 'arm64', '-mmacosx-version-min=12.0', '-O2', '-fobjc-arc', '-Wall', '-Werror',
    '-I', headers, '-framework', 'AppKit',
    // The Node-API symbols come from the process that loads it.
    '-undefined', 'dynamic_lookup',
    '-o', out, ...sources,
  ], { stdio: 'inherit' });
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Usage: node build-desktop-haptics.mjs <out>');
  buildHaptics(resolve(process.argv[2]));
}
