/**
 * The app icon's unread badge (macOS Dock, Linux launchers that support it).
 * The count is the Host's Messages badge (`attention:badge`), so it matches
 * the in-app Messages badge; 0 shows nothing.
 *
 * `app.setBadgeCount` is documented for macOS and Linux. Windows has no
 * count badge in Electron (only taskbar overlay icons), so the badge is a
 * no-op there; any platform refusal or throw is swallowed.
 */
export interface BadgeCountApp {
  setBadgeCount?(count?: number): boolean;
}

export const DOCK_BADGE_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(['darwin', 'linux']);

export class DockBadge {
  private shown: number | null = null;

  constructor(
    private readonly app: BadgeCountApp,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  get supported(): boolean {
    return DOCK_BADGE_PLATFORMS.has(this.platform) && typeof this.app.setBadgeCount === 'function';
  }

  /** The count last applied; null before the first one. */
  get current(): number | null {
    return this.shown;
  }

  set(count: number): void {
    const next = Number.isInteger(count) && count > 0 ? count : 0;
    if (next === this.shown || !this.supported) return;
    try {
      this.app.setBadgeCount!(next);
      this.shown = next;
    } catch (error) {
      console.warn('[desktop] app badge could not be set', error);
    }
  }

  clear(): void {
    this.set(0);
  }
}
