import type { Db } from '../../storage/db.js';
import { GroupManagement } from './adapter.js';
import type { GroupCore } from './adapter.js';
import { GroupInteractions } from './interactions.js';

import { GroupRooms } from './rooms.js';
import { GroupDecisions } from './decisions.js';
import type { GroupViewer } from './timeline.js';
import { GroupDirectory } from './directory.js';
import { GroupReader } from './reader.js';
import { groupProviderScope, groupDeliveryText } from './provider-scope.js';
import { GroupTimeline } from './timeline.js';
import { GroupPublication } from './publication.js';
import { GroupFollowedThreads } from './followed.js';
import { groupMethods } from './methods.js';
import type { OwnerGroupOperations } from '../../web/routes/pa-channel.js';
import type { Scope } from './adapter.js';

export function createGroupAdapter(db: Db, core: GroupCore, enabled = false) {
  if (!enabled) return undefined;
  const management = new GroupManagement(db, core);
  return { management, interactions: new GroupInteractions(management) };
}

// Supply ownerOperations to Core's existing Host route registration. The other
// adapters bind to the authenticated delivery/reader and followed-list registries.
export function createGroupHost(
  db: Db,
  effects: ConstructorParameters<typeof GroupRooms>[1] & {
    followedChanged(thread: Scope & { rootId: string }): number;
  },
  material: ConstructorParameters<typeof GroupTimeline>[1],
  enabled = false,
) {
  if (!enabled) return undefined;
  const rooms = new GroupRooms(db, effects);
  const adapter = createGroupAdapter(db, rooms, true)!;
  const decisions = new GroupDecisions(adapter.management, material.ownerOccurrence);
  const timeline = new GroupTimeline(adapter.management, material, decisions);
  const followed = new GroupFollowedThreads(adapter.management, {
    root: (q) => timeline.followedRoot(q),
    changed: (q) => effects.followedChanged(q),
  });
  const publication = new GroupPublication(
    adapter.management,
    adapter.interactions,
    (input) => timeline.append(input),
    followed,
  );
  const ownerOperations: OwnerGroupOperations = groupMethods(adapter, { kind: 'owner', id: 'owner-local' }, (q) =>
    timeline.hintPage(q, { kind: 'owner' }),
  );
  const reader = new GroupReader(adapter.management, timeline, followed);
  return {
    ...adapter,
    decisions,
    navigateDecision(viewer: GroupViewer, occurrenceId: string, input: unknown) {
      return decisions.navigate(reader, viewer, occurrenceId, input);
    },
    rooms,
    timeline,
    followed,
    publication,
    ownerOperations,
    providerScope: (dispatchId: string, previousScope: string | null) =>
      groupProviderScope(adapter.management, dispatchId, previousScope, (o) => timeline.roomSummary(o)),
    deliveryText: (dispatchId: string) =>
      groupDeliveryText(adapter.management, dispatchId, (o) => timeline.trigger(o)),
    directory: new GroupDirectory(db, rooms, timeline, material.ownerName),
    reader,
  };
}
