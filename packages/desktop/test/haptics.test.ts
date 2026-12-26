import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ALIGN_CHANNEL, createAlignmentTap, HAPTICS_ADDON, listenForAlignment } from '../src/haptics.js';

const require = createRequire(import.meta.url);

describe('the trackpad tap', () => {
  const made = (load: (path: string) => unknown, platform: NodeJS.Platform = 'darwin') => {
    const logged: string[] = [], loaded: string[] = [];
    const tap = createAlignmentTap('/app/haptics.node', { platform, log: message => logged.push(message), load: path => { loaded.push(path); return load(path); } });
    return { tap, logged, loaded };
  };

  it('loads the addon with the first tap and calls it once per tap', () => {
    let taps = 0;
    const { tap, logged, loaded } = made(() => ({ align: () => { taps += 1; } }));
    assert.deepEqual(loaded, []);
    tap(); tap(); tap();
    assert.deepEqual([taps, loaded, logged], [3, ['/app/haptics.node'], []]);
  });

  it('can load the addon ahead, without a tap', () => {
    let taps = 0;
    const { tap, loaded } = made(() => ({ align: () => { taps += 1; } }));
    tap.prepare(); tap.prepare();
    assert.deepEqual([taps, loaded.length], [0, 1]);
    tap();
    assert.deepEqual([taps, loaded.length], [1, 1]);
  });

  for (const [name, load] of [
    ['is missing', () => { throw new Error('ENOENT'); }],
    ['is something else', () => ({})],
    ['fails', () => ({ align: () => { throw new Error('no'); } })],
  ] as const) {
    it(`does nothing, and says so once, when the addon ${name}`, () => {
      const { tap, logged, loaded } = made(load);
      tap(); tap(); tap();
      assert.deepEqual([loaded.length, logged.length], [1, 1]);
    });
  }

  it('is silent on other systems', () => {
    const { tap, logged, loaded } = made(() => { throw new Error('not here'); }, 'linux');
    tap();
    assert.deepEqual([loaded, logged], [[], []]);
  });

  it('comes from the main window only', () => {
    const listeners = new Map<string, (event: { sender: unknown }) => void>();
    const mine = {}; let taps = 0;
    listenForAlignment({ on: (channel: string, listener: never) => { listeners.set(channel, listener); } } as never, sender => sender === mine, () => { taps += 1; });
    listeners.get(ALIGN_CHANNEL)!({ sender: {} });
    assert.equal(taps, 0);
    listeners.get(ALIGN_CHANNEL)!({ sender: mine });
    assert.equal(taps, 1);
  });
});

// Built with the compiler and the Node headers of this machine, as packaging does.
const headers = join(process.execPath, '..', '..', 'include', 'node', 'node_api.h');
const buildable = process.platform === 'darwin' && process.arch === 'arm64' && existsSync('/usr/bin/clang') && existsSync(headers);
describe('the addon', { skip: buildable ? false : 'needs macOS arm64, clang and the Node headers' }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gian-haptics-')));
  after(() => rmSync(root, { recursive: true, force: true }));

  it('builds, is signed beside the Host, and loads and taps in Electron', async t => {
    const { buildHaptics } = await import(new URL('../../../scripts/build-desktop-haptics.mjs', import.meta.url).href) as { buildHaptics(out: string): string };
    const { signHaptics } = require('../ci-sign-node.cjs') as { signHaptics(app: string, options: { identity: string }): string };
    const app = join(root, 'Fixture.app');
    const runtime = join(app, 'Contents', 'Resources', 'runtime');
    mkdirSync(runtime, { recursive: true });
    const addon = buildHaptics(join(runtime, HAPTICS_ADDON));
    assert.equal(signHaptics(app, { identity: '-' }), addon);
    execFileSync('lipo', [addon, '-verify_arch', 'arm64']);
    execFileSync('codesign', ['--verify', '--strict', addon]);
    // As plain Node: no window, no Dock icon.
    const loads = (binary: string) => JSON.parse(execFileSync(binary, ['-e', `
      const { align } = require(${JSON.stringify(addon)});
      console.log(JSON.stringify([process.versions.electron?.split('.')[0] ?? 'node', typeof align, align() === undefined]));
    `], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })) as unknown;
    assert.deepEqual(loads(process.execPath), ['node', 'function', true]);
    // Electron fetches its binary when it is first asked for: use it, don't ask.
    const electron = dirname(require.resolve('electron/package.json'));
    if (!existsSync(join(electron, 'path.txt'))) { t.diagnostic('Electron is not downloaded here'); return; }
    assert.deepEqual(loads(join(electron, 'dist', readFileSync(join(electron, 'path.txt'), 'utf8'))), ['43', 'function', true]);
  });
});
