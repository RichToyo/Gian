/**
 * Session actions for a session running here: Side Chat and Fork follow the
 * catalog and the session's own availability, the session menu offers Fork
 * and Force recover, and a terminal opens. (The cases for sessions mirrored
 * from another Gian left with Remote & Devices in 0.8.2.)
 */
import { act, render, renderHook, screen } from '@testing-library/react';
import type { Session, Workspace } from '@gian/shared';
import { describe, expect, it, vi } from 'vitest';

import { sessionActionControlState } from '../src/components/action-gating.js';
import type { CatalogActionDescriptor } from '../src/components/composer/capabilities.js';
import { useTopbarModel } from '../src/controllers/use-topbar-model.js';
import { useWorkbench } from '../src/controllers/use-workbench.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { Menu } from '../src/ui/index.js';
import { conversationMenuEntries } from '../src/workbench/conversation-menu.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return { ...actual, loadAllFiles: vi.fn().mockResolvedValue([]), loadApps: vi.fn().mockResolvedValue([]) };
});

const t = (key: string) => EN[key] ?? key;

const workspace = {
  id: 'workspace-1', name: 'demo', path: '/tmp/w1', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z',
} as Workspace;

const localSession = {
  id: 'session-local', name: 'Local session', type: 'coding', task_id: null, workspace_id: 'workspace-1',
  executor: 'codex', status: 'idle', archived: 0, completed_at: null, worktree_path: null, branch: null,
  available_actions: {
    'sidechat.create': { enabled: true }, 'session.fork': { enabled: true }, 'session.fork.atTurn': { enabled: true },
  },
} as unknown as Session;

const catalog: CatalogActionDescriptor[] = [
  { id: 'sidechat.create', supported: true },
  { id: 'session.fork', supported: true },
  { id: 'session.fork.atTurn', supported: true },
];

describe('session actions', () => {
  it('enable Side Chat and Fork when the catalog and the session allow them', () => {
    for (const id of ['sidechat.create', 'session.fork', 'session.fork.atTurn']) {
      expect(sessionActionControlState(localSession, catalog, id)).toEqual({ visible: true, enabled: true });
    }
  });

  function openSessionMenu(session: Session) {
    function SessionMenu() {
      const model = useTopbarModel({
        mode: 'sessions', activeTaskId: null, activeSubtaskId: null, activeSession: session,
        activeWorkspace: session.workspace_id ? workspace : null, activeWorktreeName: null, workingTrees: [],
        refreshWorkingTrees: () => {}, wtView: null, setWtView: () => {}, viewedWorkingTreeId: () => null,
        activeSessionRecovering: false,
        forkHead: { control: sessionActionControlState(session, catalog, 'session.fork'), forking: false, onFork: vi.fn() },
        onAssignSessionTask: () => {},
        ops: { dispatch: vi.fn() } as unknown as OperationDispatcher,
        t,
      });
      return <Menu anchor={document.body} entries={conversationMenuEntries(model.sessionMenu, { otherSide: 'right' }, t)} onClose={() => {}} />;
    }
    render(<LocaleProvider locale="en"><SessionMenu /></LocaleProvider>);
  }

  it('offer Fork and Force recover in the session menu', () => {
    openSessionMenu(localSession);
    expect(screen.getByTestId('ctx-fork')).toBeEnabled();
    expect(screen.getByTestId('ctx-recover')).toBeEnabled();
  });

  it('open a terminal through the rail toggle', async () => {
    const { result } = renderHook(() => useWorkbench({
      authStatus: 'authenticated', dispatch: vi.fn(), sessions: [localSession],
      activeSessionId: localSession.id, activeSession: localSession, activeWorkspace: workspace, workspaces: [workspace],
      workingTrees: [], mode: 'sessions', activeSubtaskId: null, t,
    }));
    await act(async () => {}); // the installed-apps load settles
    act(() => result.current.toggleRail('terminal'));
    expect(result.current.wbTabs.filter(tab => tab.group === 'term')).toHaveLength(1);
    expect(result.current.activeRail).toBe('terminal');
  });
});
