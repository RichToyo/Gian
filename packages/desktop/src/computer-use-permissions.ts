import type { desktopCapturer, systemPreferences } from 'electron';

export interface ComputerUsePermissionResult {
  supported: boolean;
}

interface ComputerUsePermissionDependencies {
  platform?: NodeJS.Platform;
  desktopCapturer: typeof desktopCapturer;
  systemPreferences: typeof systemPreferences;
  openSettings: (pane: 'Privacy_ScreenCapture' | 'Privacy_Accessibility') => Promise<unknown>;
}

export async function requestComputerUsePermissions(
  dependencies: ComputerUsePermissionDependencies,
): Promise<ComputerUsePermissionResult> {
  if ((dependencies.platform ?? process.platform) !== 'darwin') return { supported: false };
  dependencies.systemPreferences.isTrustedAccessibilityClient(true);
  try {
    await dependencies.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
    });
  } catch {
    // The settings panes below remain available when native capture registration fails.
  }
  await dependencies.openSettings('Privacy_ScreenCapture');
  if (!dependencies.systemPreferences.isTrustedAccessibilityClient(false)) {
    await dependencies.openSettings('Privacy_Accessibility');
  }
  return { supported: true };
}

export async function openComputerUsePermissionSettings(
  dependencies: ComputerUsePermissionDependencies,
): Promise<ComputerUsePermissionResult> {
  if ((dependencies.platform ?? process.platform) !== 'darwin') return { supported: false };
  await dependencies.openSettings('Privacy_ScreenCapture');
  await dependencies.openSettings('Privacy_Accessibility');
  return { supported: true };
}
