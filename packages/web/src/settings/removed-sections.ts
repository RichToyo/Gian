/**
 * Settings items removed in 0.8.2 (owner decision Q3). Remote & Devices is
 * gone: an old deep link to it (the `remote` Settings key, or a pairing
 * notification) opens Settings › General instead, and the first such
 * redirect on this install says why with a toast. The redirect itself is
 * the `remote` row of the Settings alias table (aliases.ts).
 */
export const REMOTE_REMOVED_NOTICE_SEEN_KEY = 'gian.v082.remoteRemoved.seen';

/** True the first time on this install, then false: the caller shows the
 *  "Remote & Devices was removed" toast only when this returns true. Storage
 *  that cannot be read or written never shows it (no repeated nagging). */
export function takeRemoteRemovedNotice(storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): boolean {
  try {
    if (storage.getItem(REMOTE_REMOVED_NOTICE_SEEN_KEY) === '1') return false;
    storage.setItem(REMOTE_REMOVED_NOTICE_SEEN_KEY, '1');
    return true;
  } catch {
    return false;
  }
}
