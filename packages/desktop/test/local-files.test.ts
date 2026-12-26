import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_LOCAL_PATHS, readLocalPaths } from '../src/local-files.js';

test('picked files and folders come back as absolute paths: nothing read, nothing capped', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gian-local-files-')));
  const folder = join(root, 'logs');
  const file = join(root, 'diagram.png');
  const big = join(root, 'huge.bin');
  mkdirSync(folder);
  writeFileSync(join(folder, 'inside.txt'), 'never listed');
  writeFileSync(file, 'png');
  writeFileSync(big, Buffer.alloc(25 * 1024 * 1024));
  symlinkSync(file, join(root, 'link.png'));
  try {
    const result = readLocalPaths([file, folder, big, join(root, 'link.png'), join(root, 'gone.txt')]);
    assert.deepEqual(result.paths, [
      { kind: 'file', path: file, name: 'diagram.png', mime: 'image/png' },
      { kind: 'folder', path: folder, name: 'logs', mime: null },
      // Over the old 20 MB copy cap: still just a path.
      { kind: 'file', path: big, name: 'huge.bin', mime: 'application/octet-stream' },
      // A link resolves to the real file.
      { kind: 'file', path: file, name: 'diagram.png', mime: 'image/png' },
    ]);
    assert.deepEqual(result.rejected, ['gone.txt']);
    assert.ok(!JSON.stringify(result).includes('inside.txt'));
    assert.equal(readLocalPaths(Array.from({ length: MAX_LOCAL_PATHS + 5 }, () => file)).paths.length, MAX_LOCAL_PATHS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the preload exposes files.pathForFile (webUtils.getPathForFile), files.pick and files.openPrivacySettings', async () => {
  let exposed: Record<string, unknown> | null = null;
  const invoked: string[] = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (_key: string, api: Record<string, unknown>) => { exposed = api; } },
    ipcRenderer: { invoke: async (channel: string) => { invoked.push(channel); return { paths: [], rejected: [] }; }, on() {}, removeListener() {}, send() {} },
    webUtils: { getPathForFile: (file: { name: string }) => {
      if (file.name === 'made-in-page') throw new Error('no path');
      return `/Users/owner/Desktop/${file.name}`;
    } },
  };
  const original = (Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load;
  (Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load = function load(request, ...rest) {
    return request === 'electron' ? electron : original.call(this, request, ...rest);
  };
  try {
    createRequire(import.meta.url)('../src/preload.cts');
  } finally {
    (Module as unknown as { _load: typeof original })._load = original;
  }
  assert.ok(exposed, 'gianDesktop exposed');
  const files = (exposed as unknown as { files: { pathForFile(file: unknown): string; pick(): Promise<unknown>; openPrivacySettings(): Promise<unknown> } }).files;
  assert.ok(Object.isFrozen(files));
  assert.equal(files.pathForFile({ name: 'notes.md' }), '/Users/owner/Desktop/notes.md');
  assert.equal(files.pathForFile({ name: 'made-in-page' }), '');
  assert.deepEqual(await files.pick(), { paths: [], rejected: [] });
  await files.openPrivacySettings();
  assert.deepEqual(invoked, ['desktop:files:pick', 'desktop:files:open-privacy-settings']);
});
