import { useSyncExternalStore } from 'react';

/**
 * A chat being dragged to change its task (T2): a repo chat dropped on a
 * task joins it; a task's chat dropped on the Repos header leaves its task.
 * The Chats list (0.7.0) renders repos and tasks as separate parts of one
 * list, so the gesture is shared here instead of living in one component.
 */
export interface AssignDrag {
  id: string;
  /** The task the chat is in, or null for a chat outside any task. */
  taskId: string | null;
}

let current: AssignDrag | null = null;
const listeners = new Set<() => void>();

export function setAssignDrag(next: AssignDrag | null): void {
  current = next;
  for (const listener of listeners) listener();
}

export function useAssignDrag(): AssignDrag | null {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => current,
  );
}
