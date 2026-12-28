import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localKinds } from '../src/local-kinds.js';

test('says of each path, in its order, whether it is a file or a folder; a link is what it leads to', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gian-local-kinds-')));
  try {
    const at = (name: string) => join(root, name);
    for (const folder of ['Project', 'With a space', 'v1.2.3', 'photo.png', 'Tool.app', '.hidden', 'locked']) mkdirSync(at(folder));
    mkdirSync(join(at('Tool.app'), 'Contents'));
    for (const file of ['notes.md', 'no ending', 'locked/inside.txt']) writeFileSync(at(file), 'x');
    symlinkSync(at('Project'), at('to-folder'));
    symlinkSync(at('to-folder'), at('to-link'));
    symlinkSync(at('notes.md'), at('to-file'));
    symlinkSync(at('was-here'), at('to-nothing'));
    symlinkSync(at('round'), at('round'));
    execFileSync('/usr/bin/mkfifo', [at('pipe')]);
    const expected = {
      Project: 'folder', 'With a space': 'folder', 'v1.2.3': 'folder', 'photo.png': 'folder', 'Tool.app': 'folder', '.hidden': 'folder',
      'notes.md': 'file', 'no ending': 'file', 'to-folder': 'folder', 'to-link': 'folder', 'to-file': 'file',
      'to-nothing': 'none', round: 'none', pipe: 'none', 'was-here': 'none', 'notes.md/inside': 'none',
    };
    assert.deepEqual(await localKinds(Object.keys(expected).map(at)), Object.values(expected));
    // A folder that may not be opened: what is in it can't be told, and it is not gone.
    chmodSync(at('locked'), 0o000);
    if (process.getuid?.() !== 0) assert.deepEqual(await localKinds([at('locked'), at('locked/inside.txt')]), ['folder', null]);
    chmodSync(at('locked'), 0o700);
    // More than one dialog gives.
    const many = Array.from({ length: 65 }, (_, i) => at(i % 2 ? 'notes.md' : 'Project'));
    assert.deepEqual(await localKinds(many), many.map((_, i) => (i % 2 ? 'file' : 'folder')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('answers for nothing but absolute paths', async () => {
  assert.deepEqual(await localKinds(['', 'relative', '/tmp\0/x', 42, null]), [null, null, null, null, null]);
  for (const paths of [undefined, null, '/tmp', { 0: '/tmp', length: 1 }]) assert.deepEqual(await localKinds(paths), []);
});

test('the page gives its files, and the preload their paths', async () => {
  let exposed: { files: { kinds(files: unknown[]): Promise<unknown> } } | null = null;
  const sent: unknown[][] = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (_key: string, api: typeof exposed) => { exposed = api; } },
    ipcRenderer: { invoke: async (...args: unknown[]) => { sent.push(args); return ['folder', null]; }, on() {}, removeListener() {}, send() {} },
    webUtils: { getPathForFile: (file: { name: string }) => { if (file.name === 'image.png') throw new Error('no path'); return `/Users/owner/Desktop/${file.name}`; } },
  };
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown }, original = loader._load;
  loader._load = function load(request, ...rest) { return request === 'electron' ? electron : original.call(this, request, ...rest); };
  try { createRequire(import.meta.url)('../src/preload.cts'); } finally { loader._load = original; }
  assert.deepEqual(await exposed!.files.kinds([{ name: 'Project', path: '/etc/passwd' }, { name: 'image.png' }]), ['folder', null]);
  assert.deepEqual(sent, [['desktop:files:kinds', ['/Users/owner/Desktop/Project', '']]]);
});
