import type { GianMenubarBridge } from '@gian/shared';
import type { MenubarBridgeV2 } from './v2-types.js';

/* The dedicated sandboxed preload (owned by the Desktop track) exposes the
 * bridge. Declared here per the contract; the renderer never sees a Host
 * token, Provider credential or arbitrary IPC, and never fetches Host URLs.
 * An 0.8.3 preload adds getSnapshotV2; older ones expose the v1 bridge only
 * (see v2-types.ts hasSnapshotV2). */
declare global {
  interface Window {
    gianMenubar?: GianMenubarBridge & Partial<Pick<MenubarBridgeV2, 'getSnapshotV2'>>;
  }
}

export function resolveMenubarBridge(): GianMenubarBridge | null {
  return typeof window !== 'undefined' && window.gianMenubar ? window.gianMenubar : null;
}
