/**
 * Files in the app (v0.8.4): it knows no session. Changing the conversation
 * changes nothing in it, a file of any folder opens in its tabs, and Changes
 * and History are beside the session they belong to.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '@gian/shared';
import { fakeLocalFiles } from '../harness/local-files.js';
import type { WorkingTree } from '../src/api.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import { filesTree } from '../src/files/files-tree.js';
import { __resetSessionSidesForTests } from '../src/panels8/SessionSide.js';
import { frontTab, openTabs } from './front-tab.js';
import { bootApp, here, rail, resetApp, searchRow, toastText, tree, view, workspace, type AppOptions, type User } from './window-app.js';
import { tipOf } from './ui.js';

// Monaco does not run in jsdom: a textarea stands in for it.
vi.mock('../src/editor/CodeEditor.js', () => ({
  CodeEditor: ({ value, readOnly, path }: { value: string; readOnly?: boolean; path: string }) => <textarea data-testid="code-editor" aria-label={path} defaultValue={value} readOnly={readOnly} />,
}));

const HOME = '/Users/owner';
const shop: Workspace = { ...workspace, path: `${HOME}/Work/shop` };
const notes: Workspace = { ...workspace, id: 'ws-2', name: 'notes', path: `${HOME}/Notes` };
const shopTree: WorkingTree = { ...tree, path: shop.path };
const notesTree: WorkingTree = { ...tree, id: 'ws:ws-2', label: 'notes', path: notes.path, branch: null, workspace_id: 'ws-2', workspace_name: 'notes' };
const DISK = () => fakeLocalFiles({
  Work: { shop: { 'app.ts': 'const app = 1;\n', src: { 'cart.ts': '' } }, other: { 'x.md': '' } },
  Notes: { 'plan.md': '# The plan\n' }, 'to do.txt': 'Water the plants\n',
}, HOME);
/** Two repos, a session in each; one of the two is no Git repository. */
const boot = (options: AppOptions = {}) => bootApp({
  disk: DISK(), workspaces: [shop, notes], trees: [shopTree, notesTree],
  sessions: [{ id: 'alpha' }, { id: 'beta', workspace_id: 'ws-2' }], ...options,
});
const row = (name: string) => within(screen.getByTestId('files-view')).findByRole('treeitem', { name });
const openChat = async (user: User, name: string) => { await user.click(await searchRow(user, name)); await waitFor(() => expect(view()).toBe('bots')); };
const list = () => screen.getByTestId('ide-sidebar').innerHTML;

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); filesTree.resetForTests(); });
afterEach(() => { cleanup(); resetApp(); clearScopeMemory(); __resetFeedback(); __resetSessionSidesForTests(); });

describe('Files knows no session', () => {
  it('changing the conversation changes nothing in it: not the folder, not what is open, not the place', async () => {
    const { user, disk } = await boot();
    await openChat(user, 'Session alpha');
    await rail(user, 'files');
    await user.click(await row('Work'));
    await user.click(await row('shop'));
    await user.click(await row('app.ts'));
    await waitFor(() => expect(frontTab()).toBe('file:ws:ws-1:app.ts'));
    await user.click(await row('src'));
    await row('cart.ts');
    const before = { html: list(), state: filesTree.get(), here: here() };

    for (const name of ['Session beta', 'Session alpha', 'Session beta']) {
      await openChat(user, name);
      disk.asked = [];
      await rail(user, 'files');
      await row('cart.ts');
      expect(list()).toBe(before.html);
      expect(here()).toEqual(before.here);
      // Coming back to Files looks whether something changed on the way to the open folders.
      expect(new Set(disk.asked)).toEqual(new Set([`list ${HOME}`, `list ${HOME}/Work`, `list ${HOME}/Work/shop`]));
    }
    const { root, open, selected, scrollTop, query } = filesTree.get();
    expect({ root, open: [...open], selected, scrollTop, query }).toEqual({ root: before.state.root, open: [...before.state.open], selected: before.state.selected, scrollTop: 0, query: '' });
  });

  it('while Files is on screen, a conversation that comes to the front elsewhere leaves it alone, also in a search', async () => {
    const { user, disk } = await boot();
    await rail(user, 'files');
    await user.type(await screen.findByTestId('files-search'), 'cart');
    await waitFor(() => expect(document.querySelectorAll('.ft-hit')).toHaveLength(1));
    const before = list();
    disk.asked = [];
    // ⌘-click opens the session behind, in Bots.
    const found = await searchRow(user, 'Session beta');
    await user.keyboard('{Meta>}');
    await user.click(found);
    await user.keyboard('{/Meta}');
    expect([view(), list(), disk.asked]).toEqual(['files', before, []]);
  });

  it('has nothing of Git: no Changes, no History, no worktrees, no “Commit or push”', async () => {
    const { user } = await boot();
    await openChat(user, 'Session alpha');
    await rail(user, 'files');
    await row('Work');
    expect(screen.getByTestId('ide-sidebar').textContent).not.toMatch(/changes|history|worktree|branch|commit|push|follow|repo/i);
    expect(within(screen.getByTestId('ide-sidebar')).queryByRole('tab')).toBeNull();
    expect(within(screen.getByTestId('ide-sidebar')).queryByRole('combobox', { name: /worktree|workspace/i })).toBeNull();
  });

  it('a layout stored while it showed History starts with Files', async () => {
    localStorage.setItem('gian.ide.layout.v1', JSON.stringify({ sidebar: { view: 'history', filesPage: 'history', collapsed: false } }));
    localStorage.setItem('gian.files.pick.v1', JSON.stringify({ workspaceId: 'ws-1', workingTreeId: 'ws:ws-1' }));
    await boot({ ready: 'files-view' });
    expect(view()).toBe('files');
    await row('Work');
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent('~');
  });
});

describe('a file opens whether or not somebody knows it', () => {
  it('one of a repo in the editor, any other one for reading, both with their whole path; and both after a restart', async () => {
    const { user, unmount } = await boot();
    await rail(user, 'files');
    await user.dblClick(await row('to do.txt'));
    await waitFor(() => expect(here()).toEqual(['files', [`file::${HOME}/to do.txt`], `file::${HOME}/to do.txt`]));
    expect(await screen.findByTestId('code-editor')).toHaveValue('Water the plants\n');
    expect(screen.getByTestId('code-editor')).toHaveAttribute('readonly');
    expect(screen.getByTestId('file-read-only')).toHaveTextContent('Read only');
    await user.click(await row('Work'));
    await user.click(await row('shop'));
    await user.click(await row('app.ts'));
    await waitFor(() => expect(openTabs()).toEqual([`file::${HOME}/to do.txt`, 'file:ws:ws-1:app.ts']));
    expect(screen.getAllByTestId('code-editor').at(-1)).not.toHaveAttribute('readonly');
    expect([...document.querySelectorAll<HTMLElement>('[data-testid="window-tabs"] [role="tab"]')].map(tipOf)).toEqual([`${HOME}/to do.txt`, `${HOME}/Work/shop/app.ts`]);
    await new Promise(resolve => setTimeout(resolve, 250));
    unmount();
    filesTree.resetForTests();
    resetApp();
    await boot({ ready: 'files-view' });
    await waitFor(() => expect(here()).toEqual(['files', [`file::${HOME}/to do.txt`, 'file:ws:ws-1:app.ts'], 'file:ws:ws-1:app.ts']));
    // The tree has the same folders open.
    await row('app.ts');
  });

  it('⌘T asks for a new tab for the next file', async () => {
    const { user } = await boot();
    await rail(user, 'files');
    await user.click(await row('to do.txt'));
    await user.keyboard('{Meta>}t{/Meta}');
    await waitFor(() => expect(screen.getByTestId('files-search')).toHaveFocus());
    await user.keyboard('cart');
    await waitFor(() => expect(document.querySelectorAll('.ft-hit')).toHaveLength(1));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(openTabs()).toEqual([`file::${HOME}/to do.txt`, 'file:ws:ws-1:src/cart.ts']));
  });

  it('“Show in Files” in the menu of its tab goes there', async () => {
    const { user } = await boot();
    await rail(user, 'files');
    await user.click(await row('Work'));
    await user.click(await row('shop'));
    await user.dblClick(await row('app.ts'));
    await user.click(await row('to do.txt'));
    act(() => filesTree.collapseAll());
    await user.pointer({ keys: '[MouseRight]', target: await screen.findByTestId('tab-file:ws:ws-1:app.ts') });
    await user.click(await screen.findByRole('menuitem', { name: 'Show in Files' }));
    expect(await row('app.ts')).toHaveAttribute('aria-selected', 'true');
  });
});

describe('Changes and History are beside the session', () => {
  const side = () => screen.queryByTestId('session-side-git-panel');
  it.each([['2', 'diff'], ['3', 'history']])('⌘%s opens them beside the session in front, also from another view', async (key, page) => {
    const { user } = await boot();
    await openChat(user, 'Session alpha');
    await rail(user, 'files');
    await user.keyboard(`{Meta>}${key}{/Meta}`);
    await waitFor(() => expect(view()).toBe('bots'));
    expect(frontTab()).toBe('chat:alpha');
    await waitFor(() => expect(side()).not.toBeNull());
    expect(within(side()!).getByTestId(`session-git-tab-${page}`)).toHaveAttribute('aria-selected', 'true');
    expect(toastText()).toBeNull();
  });

  it('says in words why not: no session, or no Git repository', async () => {
    const { user } = await boot();
    await rail(user, 'files');
    await user.keyboard('{Meta>}2{/Meta}');
    expect(toastText()).toContain('Changes and History belong to a session. Open one first.');
    expect(view()).toBe('files');
    act(() => __resetFeedback());
    await openChat(user, 'Session beta');
    await user.keyboard('{Meta>}3{/Meta}');
    expect(toastText()).toContain('“Session beta” does not run in a Git repository, so it has no Changes or History.');
    expect(side()).toBeNull();
  });
});

describe('New session here', () => {
  const pick = async (user: User, name: string) => {
    await user.pointer({ keys: '[MouseRight]', target: await row(name) });
    await user.click(await screen.findByRole('menuitem', { name: 'New session here' }));
  };
  it('in a repo of Gian starts one there', async () => {
    const { user } = await boot();
    await rail(user, 'files');
    await pick(user, 'Notes');
    await waitFor(() => expect(here()).toEqual(['bots', ['new-chat:'], 'new-chat:']));
    await waitFor(() => expect(within(document.querySelector<HTMLElement>('.pane-body:not([hidden])')!).getByText('notes')).toBeInTheDocument());
  });

  it('in another folder first asks to add it, with the folder filled in', async () => {
    const { user } = await boot();
    await rail(user, 'files');
    await user.click(await row('Work'));
    await pick(user, 'other');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect([...dialog.querySelectorAll('input')].map(input => input.value)).toContain(`${HOME}/Work/other`));
    expect([...dialog.querySelectorAll('input')].map(input => input.value)).toContain('other');
    expect(view()).toBe('files');
  });
});

it('“Show hidden files” in the menu of Files is the setting', async () => {
  const { user, requests } = await boot();
  await rail(user, 'files');
  await row('Work');
  await user.click(screen.getByTestId('files-menu'));
  await user.click(screen.getByRole('menuitemcheckbox', { name: 'Show hidden files' }));
  await waitFor(() => expect(requests.find(item => /^(PUT|PATCH|POST) \/api\/settings/.test(item.call))?.body).toMatchObject({ tools: { files: { show_hidden_files: true } } }));
});
