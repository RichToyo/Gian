/** The page of a workspace (v0.8.5): one header, one row of tabs, sections, and CLAUDE.md in the pane at the right. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GianWs } from '../src/ws.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetFeedback } from '../src/feedback.js';
import { WorkspacePage } from '../src/views/WorkspacePage.js';

const world = vi.hoisted(() => ({
  dispatch: vi.fn<(name: string, input: unknown) => { id: string }>(() => ({ id: 'run-1' })),
  run: undefined as { phase: string; error?: string } | undefined,
  claudeMd: '# notes\n',
}));
vi.mock('../src/api.js', () => ({
  loadSessions: vi.fn(async () => [{ id: 's1', workspace_id: 'w1' }, { id: 's2', workspace_id: 'w1' }, { id: 's3', workspace_id: 'other' }, { id: 's4', workspace_id: 'w1', hidden: true }] as Session[]),
  loadArchivedSessions: vi.fn(async () => [{ id: 'old', workspace_id: 'w1', name: 'An old session', executor: 'codex', branch: 'fix/old', updated_at: '2026-01-05 09:30:00' }] as Session[]),
  loadClaudeMd: vi.fn(async () => world.claudeMd),
  loadRepoInfo: vi.fn(async () => ({ git: { isRepo: true, remote: 'https://git.example.test/demo.git', pendingOp: null } })),
  loadBranches: vi.fn(async () => [
    { name: 'main', worktreePath: '/tmp/demo', lastCommit: null, session: null },
    { name: 'fix/login', worktreePath: '/tmp/demo-login', lastCommit: null, session: { id: 's1', name: 'Fix login' } },
    { name: 'later', worktreePath: null, lastCommit: { age: '3 days ago' }, session: null },
  ]),
  loadWorkspaceTrees: vi.fn(async () => [
    { id: 'm', kind: 'main', label: 'main', path: '/tmp/demo', isDirty: false, modifiedCount: 0 },
    { id: 'wt', kind: 'worktree', label: 'Fix login', path: '/tmp/demo-login', isDirty: true, modifiedCount: 4, session: { id: 's1' } },
  ]),
}));
vi.mock('../src/operations/use-operations.js', () => ({
  useOperationDispatch: () => world.dispatch,
  useOperationPending: () => false,
  useOperationRun: (id: string | undefined) => (id ? world.run : undefined),
}));

const workspace = { id: 'w1', name: 'demo-app', path: '/tmp/demo', created_at: '2026-01-02 08:15:00' } as Workspace;
const ws = { onMessage: () => () => {} } as unknown as GianWs;
const onChange = vi.fn();
const page = async (of: Workspace | null = workspace) => {
  const made = render(<><WorkspacePage workspace={of} ws={ws} onChange={onChange} /><Toaster /></>);
  if (of) await screen.findByText('fix/login');
  return made;
};
const item = async (button: HTMLElement, name: string | RegExp) => {
  await userEvent.click(button);
  return screen.getByRole('menuitem', { name });
};
const row = (branch: string) => screen.getByText(branch).closest<HTMLElement>('.ui-row')!;

describe('the page of a workspace', () => {
  beforeEach(() => { vi.clearAllMocks(); __resetFeedback(); world.run = undefined; });
  afterEach(() => { vi.useRealTimers(); });

  it('says what it is: its folder, its remote, and each branch with where it is checked out', async () => {
    await page();
    expect(screen.getByRole('button', { name: 'demo-app' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 }).map(title => title.textContent)).toEqual(['About', 'Remote', 'Local branches']);
    expect(within(screen.getByTestId('workspace-page').querySelector('header')!).getByText('/tmp/demo')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View on GitHub' })).toHaveAttribute('href', 'https://git.example.test/demo.git');
    expect(row('main')).toHaveTextContent('main tree');
    expect(row('main')).toHaveTextContent('clean');
    expect(row('fix/login')).toHaveTextContent('Fix login');
    expect(row('fix/login')).toHaveTextContent('4 changed');
    expect(row('fix/login')).toHaveAttribute('data-wt-id', 'wt:s1');
    expect(row('later')).toHaveTextContent('3 days ago');
    // No button that opens an empty menu.
    expect(within(row('later')).queryByRole('button')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Fetch' }));
    expect(world.dispatch).toHaveBeenCalledWith('git.fetch', { workspaceId: 'w1' });
  });

  it('is renamed in the header, from the menu of its name', async () => {
    await page();
    fireEvent.click(await item(screen.getByTestId('workspace-more'), 'Rename workspace'));
    await userEvent.clear(screen.getByTestId('workspace-name'));
    await userEvent.type(screen.getByTestId('workspace-name'), 'demo{Enter}');
    expect(world.dispatch).toHaveBeenCalledWith('workspace.rename', { workspaceId: 'w1', name: 'demo' });
    expect(screen.queryByTestId('workspace-name')).toBeNull();
  });

  it('is deleted after a question that says what becomes of its sessions; what goes wrong stands on the page', async () => {
    const { rerender } = await page();
    fireEvent.click(await item(screen.getByTestId('workspace-more'), 'Delete workspace'));
    const ask = await screen.findByRole('alertdialog');
    expect(ask).toHaveTextContent('Its 2 sessions move to Unfiled.');
    expect(world.dispatch).not.toHaveBeenCalled();
    world.run = { phase: 'failed', error: 'It is in use' };
    await userEvent.click(within(ask).getByRole('button', { name: 'Delete' }));
    expect(world.dispatch).toHaveBeenCalledWith('workspace.delete', { workspaceId: 'w1' });
    expect(await screen.findByTestId('workspace-delete-error')).toHaveTextContent('It is in use');
    expect(onChange).not.toHaveBeenCalled();
    world.run = { phase: 'confirmed' };
    rerender(<><WorkspacePage workspace={{ ...workspace }} ws={ws} onChange={onChange} /><Toaster /></>);
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  });

  it('has its archived sessions on the second tab', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 5, 1) }); // in the session's year, which it then leaves out
    await page();
    await userEvent.click(screen.getByRole('button', { name: 'Archived' }));
    const old = await screen.findByTestId('archived-session-old');
    expect(old).toHaveTextContent('An old session');
    expect(old).toHaveTextContent(/Codex · fix\/old · Jan 5, \d\d:30/);
    await userEvent.click(within(old).getByRole('button', { name: 'Restore' }));
    expect(world.dispatch).toHaveBeenCalledWith('session.archive', { sessionId: 'old', archived: false });
  });

  it('opens CLAUDE.md in the pane at the right, and asks before text is lost', async () => {
    await page();
    fireEvent.click(await item(within(row('main')).getByRole('button', { name: 'More actions' }), 'Edit CLAUDE.md'));
    const pane = screen.getByTestId('claude-md-pane');
    const text = await within(pane).findByRole('textbox', { name: 'CLAUDE.md' });
    await waitFor(() => expect(text).toHaveValue('# notes\n'));
    await userEvent.type(text, 'more');
    await userEvent.click(within(pane).getByRole('button', { name: /^Close/ }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Keep editing' }));
    expect(text).toHaveValue('# notes\nmore');
    await userEvent.click(within(pane).getByRole('button', { name: /^Close/ }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByTestId('claude-md-pane')).toBeNull());
    // Nothing typed: it closes at once.
    fireEvent.click(await item(within(row('main')).getByRole('button', { name: 'More actions' }), 'Edit CLAUDE.md'));
    await act(async () => { await Promise.resolve(); });
    await userEvent.click(within(screen.getByTestId('claude-md-pane')).getByRole('button', { name: /^Close/ }));
    expect(screen.queryByTestId('claude-md-pane')).toBeNull();
  });

  it('without a workspace it says so', async () => {
    await page(null);
    expect(screen.getByText('Select a Repo to view details.')).toBeInTheDocument();
  });
});
