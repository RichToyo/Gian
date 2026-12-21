import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('GitHub Connect is available in production and configured GianDev only', () => {
  const source = stripTypeScriptTypes(readFileSync(new URL('../src/preload.cts', import.meta.url), 'utf8'));
  function load(argv: string[]) {
    const exposed: Record<string, { githubAuth?: { getState(): unknown } }> = {};
    runInNewContext(source, {
      process: { argv },
      require: () => ({
        contextBridge: {
          exposeInMainWorld(name: string, value: typeof exposed[string]) { exposed[name] = value; },
        },
        ipcRenderer: { invoke: (channel: string) => channel },
      }),
    });
    return exposed.gianDesktop?.githubAuth;
  }
  const dev = '--gian-desktop-variant=development';
  assert.equal(load([dev]), undefined);
  assert.equal(load([dev, '--gian-dev-github-auth'])?.getState(), 'desktop:github-auth:get-state');
  assert.equal(load(['--gian-desktop-variant=production'])?.getState(), 'desktop:github-auth:get-state');
});
