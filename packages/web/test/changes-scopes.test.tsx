// Coverage for the Codex-aligned Changes scope picker (FILE-011, web side):
//   The Changes inspector offers six scopes — Last turn, All changes, Added,
//   Unadded, Committed, Branch — grouped Last Turn | working-tree slices |
//   history scopes with hairline separators, via a custom ✓-marked FLAT
//   dropdown (no nested submenus), defaults to Branch, persists the choice,
//   re-queries on switch, and hides the per-file stage toggle outside the
//   working-tree scopes. The primary scope stays in the title row; context
//   picking lives beneath it: Committed shows a searchable commit picker,
//   Branch shows `<head> → <base ⌄>` with a contained searchable branch list.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Inspector } from '../src/components/Inspector.js';
import { renderWithOperations } from './operation-test-utils.js';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  __resetChangesDiffForTests,
  applyChangesScopeRequest,
} from '../src/controllers/use-changes-diff.js';

vi.mock('../src/api.js', () => ({
  loadChanged: vi.fn().mockResolvedValue([
    { path: 'a.ts', kind: 'update', staged: false, added: 1, removed: 0 },
  ]),
  loadCommits: vi.fn().mockResolvedValue([]),
  loadBranchList: vi.fn().mockResolvedValue({
    head: 'feature',
    base: 'origin/main',
    branches: [
      'main',
      'feature',
      'origin/main',
      'feature/this-is-a-very-long-branch-name-that-must-not-expand-the-inspector',
    ],
  }),
  loadTree: vi.fn().mockResolvedValue([]),
  loadAllFiles: vi.fn().mockResolvedValue({ files: [], truncated: false }),
  stageFile: vi.fn().mockResolvedValue(true),
  unstageFile: vi.fn().mockResolvedValue(true),
}));

import * as api from '../src/api.js';
const loadChanged = vi.mocked(api.loadChanged);
const loadCommits = vi.mocked(api.loadCommits);
const loadBranchList = vi.mocked(api.loadBranchList);
const OWNER_SESSION_ID = 'session-current';
const OWNER_SCOPE_KEY = `gian.changes.scope.${OWNER_SESSION_ID}`;
const OWNER_BASE_KEY = `gian.changes.base.${OWNER_SESSION_ID}.wt:s1`;

function renderChanges() {
  renderWithOperations(
    <LocaleProvider locale="en">
      <Inspector
        tab="changes"
        workingTreeId="wt:s1"
        workingTrees={[]}
        onOpenFile={vi.fn()}
        activeSessionId={OWNER_SESSION_ID}
        canCommit={false}
        onComposePrompt={vi.fn()}
      />
    </LocaleProvider>,
  );
}

async function openScopeMenu(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByTestId('changes-scope'));
  return screen.getByRole('menu');
}

async function pickScope(user: ReturnType<typeof userEvent.setup>, name: RegExp): Promise<void> {
  const menu = await openScopeMenu(user);
  await user.click(within(menu).getByRole('menuitemradio', { name }));
}

describe('Changes scope picker', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetChangesDiffForTests();
    loadChanged.mockClear();
    loadCommits.mockClear();
    loadBranchList.mockClear();
  });

  it('defaults to Branch and queries the branch scope', async () => {
    renderChanges();
    expect(screen.getByTestId('changes-scope').textContent).toContain('Branch');
    // What is compared, and with which branch, stand in one row over the files.
    expect(screen.getByTestId('changes-base').parentElement).toBe(screen.getByTestId('changes-scope').parentElement);
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'branch', null, null, 'session-current', undefined));
  });

  it('lists the six scopes grouped in order, with a ✓ on the active one', async () => {
    const user = userEvent.setup();
    renderChanges();
    const menu = await openScopeMenu(user);
    expect(within(menu).getAllByRole('menuitemradio').map(item => item.textContent)).toEqual([
      'Last turn', 'All changes', 'Added', 'Unadded', 'Committed', 'Branch',
    ]);
    // Two hairline separators: before All changes and before Committed.
    expect(within(menu).getAllByRole('separator')).toHaveLength(2);
    // Branch is the active one: checked, with the mark.
    const active = within(menu).getByRole('menuitemradio', { checked: true });
    expect(active).toHaveTextContent('Branch');
    expect(active.querySelector('.ui-menu-check')).not.toBeNull();
  });

  it('switching scope re-queries and persists the choice', async () => {
    const user = userEvent.setup();
    renderChanges();
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'branch', null, null, 'session-current', undefined));

    await pickScope(user, /Unadded/);

    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'unstaged', null, null, 'session-current', undefined));
    expect(localStorage.getItem(OWNER_SCOPE_KEY)).toBe('unstaged');
    // Trigger now reflects the new scope.
    expect(screen.getByTestId('changes-scope').textContent).toContain('Unadded');
  });

  it('Committed shows a second-row commit picker; picking one pins its sha', async () => {
    const user = userEvent.setup();
    loadCommits.mockResolvedValue([
      { sha: 'abc1234def0000', subject: 'feat: first', rel: '19 hours ago' },
      { sha: '0000ffff11112222', subject: 'fix: second', rel: '2 days ago' },
    ]);
    renderChanges();
    await pickScope(user, /Committed/);
    await waitFor(() => expect(loadCommits).toHaveBeenCalledWith('wt:s1'));
    // Beside it stands the commit, with the default (latest commit).
    const rowBtn = screen.getByTestId('changes-base');
    expect(rowBtn.textContent).toContain('Latest commit');
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'commit', null, null, 'session-current', undefined));

    await user.click(rowBtn);
    await user.click(await screen.findByText('feat: first'));
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'commit', 'abc1234def0000', null, 'session-current', undefined));
    // Row button reflects the pinned commit (short sha).
    expect(screen.getByTestId('changes-base').textContent).toContain('abc1234');
  });

  it('Branch shows a `<head> → <base>` second row; picking a base re-queries with it', async () => {
    const user = userEvent.setup();
    renderChanges();
    // Default scope is Branch — the second row names the remote default.
    await waitFor(() => expect(loadBranchList).toHaveBeenCalledWith('wt:s1'));
    const row = screen.getByTestId('changes-base').parentElement!;
    expect(row.textContent).toContain('feature');
    expect(row.textContent).toContain('→');
    expect(row.textContent).toContain('origin/main');

    await user.click(screen.getByTestId('changes-base'));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByText(/Auto/)).toBeNull();
    expect(within(menu).getAllByRole('menuitemradio', { name: /origin\/main$/ })).toHaveLength(1);
    const longBranch = within(menu).getByText('feature/this-is-a-very-long-branch-name-that-must-not-expand-the-inspector');
    // Cut off, the tooltip has all of it.
    expect(longBranch.closest('button')).toHaveAttribute('data-tip-cut', longBranch.textContent);
    await user.click(within(menu).getByRole('menuitemradio', { name: 'main' }));
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'branch', null, 'main', 'session-current', undefined));
    // The explicit base is remembered per working tree.
    expect(localStorage.getItem(OWNER_BASE_KEY)).toBe('main');
  });

  it('hides the stage toggle outside the working-tree scopes', async () => {
    const user = userEvent.setup();
    renderChanges();
    // Branch (default, a history scope): the file row has no stage chip.
    await screen.findByText('a.ts');
    expect(document.querySelector('.changes-stage')).toBeNull();

    // Switch to Unadded (a working-tree scope): the stage chip appears.
    await pickScope(user, /Unadded/);
    await waitFor(() => expect(document.querySelector('.changes-stage')).not.toBeNull());
  });

  it('accepts a stored "all" scope as All changes', async () => {
    localStorage.setItem(OWNER_SCOPE_KEY, 'all');
    renderChanges();
    expect(screen.getByTestId('changes-scope').textContent).toContain('All changes');
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'all', null, null, 'session-current', undefined));
  });

  it('an external scope request (transcript show-changes entry) forces All changes and persists it', async () => {
    localStorage.setItem(OWNER_SCOPE_KEY, 'branch');
    renderChanges();
    // App writes the use-changes-diff store directly (the inspector's old
    // scopeRequest prop is gone).
    act(() => applyChangesScopeRequest('wt:s1', 'all', undefined, OWNER_SESSION_ID));
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith('wt:s1', 'all', null, null, 'session-current', undefined));
    expect(screen.getByTestId('changes-scope').textContent).toContain('All changes');
    expect(localStorage.getItem(OWNER_SCOPE_KEY)).toBe('all');
  });

  it('pins a Diff-chip request to its exact session and turn', async () => {
    renderChanges();
    act(() => applyChangesScopeRequest(
      'wt:s1',
      'lastturn',
      { sessionId: 'session-card', turn: 7 },
      OWNER_SESSION_ID,
    ));
    await waitFor(() => expect(loadChanged).toHaveBeenCalledWith(
      'wt:s1',
      'lastturn',
      null,
      null,
      'session-card',
      7,
    ));
  });
});
