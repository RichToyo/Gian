/** Whether the desktop app can ask for a folder. */
export const canPickFolder = (): boolean => !!window.gianDesktop?.files?.pick;

/** Asks the desktop app for one folder; null in a browser or on cancel. */
export async function pickFolder(): Promise<string | null> {
  const result = await window.gianDesktop?.files?.pick?.();
  return result?.paths.find(item => item.kind === 'folder')?.path ?? null;
}
