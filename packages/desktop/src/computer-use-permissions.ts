import { findCuaDriver, runDriver } from './computer-use.js';

export interface ComputerUsePermissionResult {
  supported: boolean;
}

// Only the explicit, main-window permission button may invoke grant.
export async function requestComputerUsePermissions(
  platform = process.platform, discover = findCuaDriver, run = runDriver,
): Promise<ComputerUsePermissionResult> {
  const path = discover();
  if (platform !== 'darwin' || !path) return { supported: false };
  await run(path, ['permissions', 'grant'], 60000);
  return { supported: true };
}

export async function openComputerUsePermissionSettings(dependencies: {
  platform?: NodeJS.Platform;
  openSettings: (pane: 'Privacy_ScreenCapture' | 'Privacy_Accessibility') => Promise<unknown>;
}): Promise<ComputerUsePermissionResult> {
  if ((dependencies.platform ?? process.platform) !== 'darwin') return { supported: false };
  await dependencies.openSettings('Privacy_ScreenCapture');
  await dependencies.openSettings('Privacy_Accessibility');
  return { supported: true };
}
