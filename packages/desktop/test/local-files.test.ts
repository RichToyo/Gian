import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WebContents } from 'electron';
import { MAX_LOCAL_PATHS, pickProgram, readLocalPaths } from '../src/local-files.js';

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

const sender = { mainFrame: {} } as WebContents;
const event = { sender, senderFrame: sender.mainFrame };
const trusted = (contents: WebContents) => contents === sender;

test('program picker accepts extensionless binaries and app bundles without filters', async () => {
  for (const path of ['/usr/bin/example', '/Applications/Example.app']) {
    const selected = await pickProgram(event, undefined, trusted, async options => {
      assert.deepEqual(options, { title: 'Choose a program', properties: ['openFile', 'showHiddenFiles'] });
      return { canceled: false, filePaths: [path] };
    });
    assert.equal(selected, path);
  }
});

test('program picker returns null on cancellation or empty selection', async () => {
  for (const result of [{ canceled: true, filePaths: ['/ignored'] }, { canceled: false, filePaths: [] }]) {
    assert.equal(await pickProgram(event, {}, trusted, async () => result), null);
  }
});

test('program picker propagates native dialog failures instead of reporting cancellation', async () => {
  await assert.rejects(pickProgram(event, {}, trusted, async () => {
    throw new Error('Panel unavailable');
  }), /Panel unavailable/);
});

test('program picker resolves existing absolute hints and ignores invalid or missing paths', async () => {
  const options = { title: '  Select agent  ', defaultPath: '  ' + process.execPath + '  ' };
  const selected = await pickProgram(event, options, trusted, async settings => {
    assert.equal(settings.defaultPath, process.execPath);
    assert.equal(settings.title, 'Select agent');
    return { canceled: false, filePaths: [process.execPath] };
  });
  assert.equal(selected, process.execPath);
  for (const defaultPath of [process.execPath + '/missing', 'relative', '/bad\0path', 42]) {
    const result = await pickProgram(event, { defaultPath, title: 'bad\ntext' }, trusted, async settings => {
      assert.equal('defaultPath' in settings, false);
      assert.equal(settings.title, 'Choose a program');
      return { canceled: false, filePaths: [process.execPath] };
    });
    assert.equal(result, process.execPath);
  }
});

test('program picker denies other windows, subframes and detached frames before opening a dialog', async () => {
  const other = { mainFrame: {} } as WebContents;
  for (const caller of [
    { sender: other, senderFrame: other.mainFrame },
    { sender, senderFrame: other.mainFrame },
    { sender, senderFrame: null },
  ]) {
    assert.equal(await pickProgram(caller, {}, trusted, async () => assert.fail('Unexpected dialog')), null);
  }
});

test('the preload exposes the frozen files bridge and forwards program picker options', async () => {
  let exposed: Record<string, unknown> | null = null;
  const invoked: unknown[][] = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (_key: string, api: Record<string, unknown>) => { exposed = api; } },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        invoked.push([channel, ...args]);
        return channel === 'desktop:files:pick-program' ? '/bin/example' : { paths: [], rejected: [] };
      },
      on() {}, removeListener() {}, send() {},
    },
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
  const files = (exposed as unknown as { files: {
    pathForFile(file: unknown): string;
    pick(): Promise<unknown>;
    pickProgram(options?: { defaultPath?: string; title?: string }): Promise<string | null>;
    openPrivacySettings(): Promise<unknown>;
  } }).files;
  assert.ok(Object.isFrozen(files));
  assert.equal(files.pathForFile({ name: 'notes.md' }), '/Users/owner/Desktop/notes.md');
  assert.equal(files.pathForFile({ name: 'made-in-page' }), '');
  assert.deepEqual(await files.pick(), { paths: [], rejected: [] });
  const options = { defaultPath: '/bin', title: 'Choose agent' };
  assert.equal(await files.pickProgram(options), '/bin/example');
  await files.openPrivacySettings();
  assert.deepEqual(invoked, [
    ['desktop:files:pick'],
    ['desktop:files:pick-program', options],
    ['desktop:files:open-privacy-settings'],
  ]);
});
