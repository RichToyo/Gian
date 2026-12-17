import assert from 'node:assert/strict';
import test from 'node:test';
import {
  openComputerUsePermissionSettings,
  requestComputerUsePermissions,
} from '../src/computer-use-permissions.js';

function dependencies(platform: NodeJS.Platform = 'darwin') {
  const accessibilityCalls: boolean[] = [];
  const sourceCalls: unknown[] = [];
  const settings: string[] = [];
  return {
    accessibilityCalls,
    sourceCalls,
    settings,
    value: {
      platform,
      systemPreferences: {
        isTrustedAccessibilityClient: (prompt: boolean) => {
          accessibilityCalls.push(prompt);
          return false;
        },
      },
      desktopCapturer: {
        getSources: async (options: unknown) => {
          sourceCalls.push(options);
          throw new Error('capture unavailable');
        },
      },
      openSettings: async (pane: string) => { settings.push(pane); },
    } as unknown as Parameters<typeof requestComputerUsePermissions>[0],
  };
}

test('macOS permission request registers both permissions and opens both panes', async () => {
  const harness = dependencies();
  assert.deepEqual(await requestComputerUsePermissions(harness.value), { supported: true });
  assert.deepEqual(harness.accessibilityCalls, [true, false]);
  assert.deepEqual(harness.sourceCalls, [{ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }]);
  assert.deepEqual(harness.settings, ['Privacy_ScreenCapture', 'Privacy_Accessibility']);
});

test('non-macOS permission actions are unsupported no-ops', async () => {
  const harness = dependencies('linux');
  assert.deepEqual(await requestComputerUsePermissions(harness.value), { supported: false });
  assert.deepEqual(await openComputerUsePermissionSettings(harness.value), { supported: false });
  assert.deepEqual(harness.accessibilityCalls, []);
  assert.deepEqual(harness.sourceCalls, []);
  assert.deepEqual(harness.settings, []);
});

test('settings fallback opens both privacy panes without requesting capture', async () => {
  const harness = dependencies();
  assert.deepEqual(await openComputerUsePermissionSettings(harness.value), { supported: true });
  assert.deepEqual(harness.accessibilityCalls, []);
  assert.deepEqual(harness.sourceCalls, []);
  assert.deepEqual(harness.settings, ['Privacy_ScreenCapture', 'Privacy_Accessibility']);
});
