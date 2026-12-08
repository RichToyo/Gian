import type { Session } from '@gian/shared';
import { reopenSubtask } from '../api.js';
import { toast } from '../feedback.js';
import { registry } from './registry.js';
import { sessionEntityKey } from './session.js';
import type { OperationDefinition } from './types.js';

const WS_TIMEOUT_MS = 10_000;

let subtaskCanonicalSink: ((sessionId: string, partial: Partial<Session>) => void) | null = null;

export function wireSubtaskCanonicalSink(
  sink: ((sessionId: string, partial: Partial<Session>) => void) | null,
): void {
  subtaskCanonicalSink = sink;
}

const taskReopenSubtask: OperationDefinition<{ sessionId: string }, { sessionId: string }> = {
  policy: 'pending',
  entityKey: input => sessionEntityKey(input.sessionId),
  execute: async input => {
    if (!(await reopenSubtask(input.sessionId))) throw new Error('reopen subtask failed');
    return { sessionId: input.sessionId };
  },
  reconcile: result => {
    subtaskCanonicalSink?.(result.sessionId, { completed_at: null });
  },
  rollback: error => toast({ kind: 'error', message: error.message }),
  timeoutMs: WS_TIMEOUT_MS,
};

registry.register('task.reopenSubtask', taskReopenSubtask);
