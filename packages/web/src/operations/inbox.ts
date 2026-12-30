import type { InboxItemPublic } from '@gian/shared';
import { markInboxRead } from '../api.js';
import { registry } from './registry.js';

/** Marks exactly the occurrence a clicked notification showed as read. A click
 *  that comes again while the first is under way joins it. */
registry.register<{ id: string; generation: number }, InboxItemPublic>('inbox.markRead', {
  policy: 'pending',
  entityKey: input => `inbox:${JSON.stringify([input.id, input.generation])}`,
  timeoutMs: 30_000,
  execute: input => markInboxRead(input.id, input.generation),
});
