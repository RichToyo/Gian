import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// v0.8.4 removed "Sign in with GitHub": no build exposes the device-flow
// bridge to the renderer, and the main process no longer answers its
// channels. GitHub release downloads keep working through the Host's
// release broker, which never reaches the renderer.
test('no desktop build exposes the GitHub sign-in bridge', () => {
  const source = stripTypeScriptTypes(readFileSync(new URL('../src/preload.cts', import.meta.url), 'utf8'));
  function load(argv: string[]) {
    const exposed: Record<string, Record<string, unknown>> = {};
    runInNewContext(source, {
      process: { argv },
      require: () => ({
        contextBridge: {
          exposeInMainWorld(name: string, value: Record<string, unknown>) { exposed[name] = value; },
        },
        ipcRenderer: { invoke: (channel: string) => channel, on: () => undefined, removeListener: () => undefined },
      }),
    });
    return exposed.gianDesktop;
  }
  for (const argv of [
    ['--gian-desktop-variant=development'],
    ['--gian-desktop-variant=development', '--gian-dev-github-auth'],
    ['--gian-desktop-variant=production'],
  ]) {
    const bridge = load(argv);
    assert.ok(bridge, `bridge exposed for ${argv.join(' ')}`);
    assert.equal('githubAuth' in bridge, false, `no githubAuth for ${argv.join(' ')}`);
  }
  assert.doesNotMatch(source, /desktop:github-auth:/);
});

test('the main process registers no GitHub sign-in channels', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(main, /desktop:github-auth:/);
  assert.doesNotMatch(main, /--gian-dev-github-auth/);
  // The release broker (anonymous, or with a token an older build saved)
  // still serves the Host's GitHub release downloads.
  assert.match(main, /new GitHubReleaseMetadataBroker\(/);
});
