// Salvaged from codex/t074-groups @ a0c2ed7 and structurally typed to stay
// decoupled from Track 2's pa/groups internals.

export interface GroupScope {
  channelId: string;
  epoch: string;
}

export interface GroupVisibilityCore {
  assertDevice(deviceId: string): void;
  position(scope: GroupScope): unknown;
}

export interface GroupVisibilityStore {
  db: { transaction<T>(fn: () => T): () => T };
  core: GroupVisibilityCore;
  visible(scope: GroupScope, deviceId: string): boolean;
}

// Invoke on every page, subscription update and resource fetch using the authenticated
// device's current read grant. Resource-specific authorization remains with the caller.
export function pairedGroupReadable(
  groups: GroupVisibilityStore | undefined,
  scope: GroupScope,
  deviceId: string,
  readGrant: boolean,
) {
  if (!groups || !readGrant) return false;
  return groups.db.transaction(() => {
    if (!groups.visible(scope, deviceId)) return false;
    groups.core.assertDevice(deviceId);
    groups.core.position(scope);
    return true;
  })();
}

// Keep ACL checks, referenced-resource checks and the data read in one SQLite snapshot.
// The adapter returns only display data and the caller issues no owner read fence.
export function readPairedGroup<T>(
  groups: GroupVisibilityStore | undefined,
  scope: GroupScope,
  deviceId: string,
  hasCurrentReadGrant: () => boolean,
  project: () => T,
) {
  if (!groups) throw new Error('Group scope unavailable');
  return groups.db.transaction(() => {
    if (!pairedGroupReadable(groups, scope, deviceId, hasCurrentReadGrant()))
      throw new Error('Group scope unavailable');
    return project();
  })();
}
