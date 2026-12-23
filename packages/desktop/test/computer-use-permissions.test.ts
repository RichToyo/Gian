import assert from 'node:assert/strict';
import test from 'node:test';
import { openComputerUsePermissionSettings, requestComputerUsePermissions } from '../src/computer-use-permissions.js';

test('explicit grant targets the driver and settings only opens privacy panes', async () => {
  const calls: string[] = [];
  const run = async (path: string, args: string[]) => {
    calls.push([path, ...args].join(' '));
    return '';
  };
  await requestComputerUsePermissions('darwin', () => '/test/driver', run);
  await requestComputerUsePermissions('linux', () => '/test/driver', run);
  await openComputerUsePermissionSettings({ platform: 'darwin', openSettings: async pane => calls.push(pane) });
  assert.deepEqual(calls, ['/test/driver permissions grant', 'Privacy_ScreenCapture', 'Privacy_Accessibility']);
});
