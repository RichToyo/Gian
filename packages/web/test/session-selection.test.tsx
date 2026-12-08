import { act, renderHook } from '@testing-library/react';
import { useRef, useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { Session } from '@gian/shared';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { useSessionSelection } from '../src/controllers/use-session-selection.js';

function useHarness(ops: OperationDispatcher, restore: (sessionId: string | null) => void) {
  const [activeSessionId, setSession] = useState<string | null>(null);
  const sessionsRef = useRef([
    { id: 'a', type: 'subtask', task_id: 'task-1', unread: 1 },
    { id: 'b', type: 'coding', task_id: null, unread: 0 },
  ] as Session[]);
  const select = useSessionSelection({ sessionsRef, setActiveSessionId: setSession, restoreChatPanelForSession: restore, ops });
  return { activeSessionId, select };
}

it('selects any conversation as is, a Task-bound one too, and marks an unread one read', () => {
  const ops = { dispatch: vi.fn() } as unknown as OperationDispatcher;
  const restore = vi.fn();
  const { result } = renderHook(() => useHarness(ops, restore));
  act(() => result.current.select('a'));
  expect(result.current.activeSessionId).toBe('a');
  expect(restore).toHaveBeenCalledWith('a');
  expect(ops.dispatch).toHaveBeenCalledWith('session.setUnread', { sessionId: 'a', unread: false });
  act(() => result.current.select('b'));
  expect(result.current.activeSessionId).toBe('b');
  expect(ops.dispatch).toHaveBeenCalledTimes(1);
});
