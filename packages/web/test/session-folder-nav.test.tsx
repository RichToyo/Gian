/**
 * 0.8 S12 (M9.6, M10.2): a Session's File sidebar navigates — ⌂ Home, an
 * editable breadcrumb with Go to folder (⌘⇧G, Tab completion) and the
 * folder switcher (this Session, Default Workspace, Gian Workspaces,
 * Pinned, Recent, Open Folder…). Served working trees list through the
 * existing tree call; other folders need the FolderApi capability.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { Session } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { __resetSessionSidesForTests, SessionFrame, setSessionSide } from '../src/panels8/SessionSide.js';
import type { FolderNav } from '../src/panels8/FolderBar.js';
import {
  __resetFolderNavForTests, configureFolderApi, recentFolders, resolveInTrees, sessionFolder,
} from '../src/panels8/folder-nav.js';
import { createMockFolderApi } from '../harness/fixtures/folder-mock.js';
import { resetV08Prefs, updateV08Prefs } from '../src/settings/prefs-adapter.js';
import { applyStartView, initialIdeLayout, type IdeLayout } from '../src/workbench/use-ide-layout.js';

const ROOT = '/Users/me/code/acme-web';
const TREES: Record<string, Array<{ name: string; type: 'dir' | 'file' }>> = {
  '': [{ name: 'src', type: 'dir' }, { name: 'README.md', type: 'file' }],
  src: [{ name: 'store', type: 'dir' }, { name: 'styles', type: 'dir' }, { name: 'stories', type: 'dir' }, { name: 'app.ts', type: 'file' }],
  'src/store': [{ name: 'cart.ts', type: 'file' }],
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  __resetSessionSidesForTests();
  __resetFolderNavForTests();
  resetV08Prefs();
  fetchMock = vi.fn(async (url: string) => {
    const match = /\/api\/working_trees\/([^/]+)\/tree\?path=(.*)$/.exec(String(url));
    if (match && match[1] === 'wt-acme') {
      const rel = decodeURIComponent(match[2]!);
      const entries = (TREES[rel] ?? []).map(entry => ({ ...entry, path: rel ? `${rel}/${entry.name}` : entry.name }));
      return new Response(JSON.stringify(entries), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('[]', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  __resetFolderNavForTests();
  resetV08Prefs();
});

function nav(overrides: Partial<FolderNav> = {}): FolderNav {
  return {
    root: ROOT,
    sessionLabel: 'acme-web',
    defaultWorkspace: '/Users/me/Workspace',
    workspaces: [
      { id: 'acme', name: 'acme-web', path: ROOT },
      { id: 'infra', name: 'infra', path: '/Users/me/code/infra' },
    ],
    trees: [{ id: 'wt-acme', path: ROOT }, { id: 'wt-infra', path: '/Users/me/code/infra' }],
    ...overrides,
  };
}

function Frame({ folderNav, onOpenFile = vi.fn(), children }: { folderNav: FolderNav; onOpenFile?: (path: string, permanent: boolean) => void; children?: ReactNode }) {
  return (
    <LocaleProvider locale="en">
      <SessionFrame session={{ id: 's1', name: 'Cart', executor: 'codex' } as Session} root={ROOT} renderStatus={() => null} branchLine="refactor/cart" folderNav={folderNav} onOpenFile={onOpenFile}
                    renderFiles={() => <p data-testid="inspector-stub">session tree</p>} renderGitDiff={() => <p>git</p>} renderGitHistory={() => null}>
        {children ?? <textarea data-testid="composer" />}
      </SessionFrame>
    </LocaleProvider>
  );
}

describe('File sidebar folder navigation (M9.6, Q19)', () => {
  it('shows ⌂ Home and a breadcrumb; a segment jumps and Home returns to the Session', async () => {
    const user = userEvent.setup();
    setSessionSide('s1', 'file');
    render(<Frame folderNav={nav()} />);
    const crumbs = screen.getByTestId('s8-crumbs');
    expect(crumbs).toHaveTextContent('~/code/acme-web');
    expect(screen.getByTestId('s8-crumb-2')).toHaveAttribute('aria-current', 'location');
    expect(screen.getByTestId('s8-folder-home')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('inspector-stub')).toBeInTheDocument();

    // ~/code is outside every served tree: today's Host can't list it.
    await user.click(screen.getByTestId('s8-crumb-1'));
    expect(sessionFolder('s1')).toBe('/Users/me/code');
    expect(await screen.findByTestId('s8-folder-gated')).toHaveTextContent('needs a newer Gian Host');
    expect(screen.getByTestId('s8-folder-home')).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByTestId('s8-folder-home'));
    expect(sessionFolder('s1')).toBeNull();
    expect(screen.getByTestId('inspector-stub')).toBeInTheDocument();
  });

  it('writes a folder outside home as its path, with one stroke at the start', async () => {
    const user = userEvent.setup();
    setSessionSide('s1', 'file');
    render(<Frame folderNav={nav()} />);
    await user.click(screen.getByTestId('s8-crumb-end'));
    await user.clear(screen.getByTestId('s8-goto-input'));
    await user.type(screen.getByTestId('s8-goto-input'), '/srv/data{Enter}');
    expect(screen.getByTestId('s8-crumbs').textContent).toMatch(/^\/\s*srv\s*\/\s*data$/);
  });

  it('lists a served folder with the existing tree call and opens files in Preview (ephemeral, double-click keeps)', async () => {
    const user = userEvent.setup();
    const onOpenFile = vi.fn();
    setSessionSide('s1', 'file');
    render(<Frame folderNav={nav()} onOpenFile={onOpenFile} />);
    await user.click(screen.getByTestId('s8-crumb-end'));
    const input = screen.getByTestId('s8-goto-input');
    await user.clear(input);
    await user.type(input, '~/code/acme-web/src{Enter}');
    const list = await screen.findByTestId('s8-folder-list');
    expect(fetchMock).toHaveBeenCalledWith('/api/working_trees/wt-acme/tree?path=src');
    expect(within(list).getAllByRole('button').map(button => button.textContent)).toEqual(['store', 'stories', 'styles', 'app.ts']);
    await user.click(within(list).getByTestId('s8-folder-entry-app.ts'));
    expect(onOpenFile).toHaveBeenLastCalledWith(`${ROOT}/src/app.ts`, false);
    await user.dblClick(within(list).getByTestId('s8-folder-entry-app.ts'));
    expect(onOpenFile).toHaveBeenLastCalledWith(`${ROOT}/src/app.ts`, true);
    await user.click(within(list).getByTestId('s8-folder-entry-store'));
    expect(await screen.findByTestId('s8-folder-entry-cart.ts')).toBeInTheDocument();
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent('~/code/acme-web/src/store');
    // Inside the Session: not a Recent folder.
    expect(recentFolders()).toEqual([]);
  });

  it('⌘⇧G opens Go to folder from the conversation; Tab completes, ↑↓ pick, ↵ opens, Esc closes', async () => {
    const user = userEvent.setup();
    render(<Frame folderNav={nav()} />);
    expect(screen.queryByTestId('session-side-file-panel')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('composer'), { key: 'G', metaKey: true, shiftKey: true });
    expect(screen.getByTestId('session-side-file-panel')).toBeInTheDocument();
    const input = screen.getByTestId('s8-goto-input');
    expect(input).toHaveValue('~/code/acme-web/');
    await user.type(input, 'src/st');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      '~/code/acme-web/src/store/Tab', '~/code/acme-web/src/stories/', '~/code/acme-web/src/styles/',
    ]);
    await user.keyboard('{Tab}');
    expect(input).toHaveValue('~/code/acme-web/src/store/');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('s8-goto')).toBeNull();

    fireEvent.keyDown(screen.getByTestId('composer'), { key: 'g', metaKey: true, shiftKey: true });
    const again = screen.getByTestId('s8-goto-input');
    await user.type(again, 'src/st');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3));
    await user.keyboard('{ArrowDown}{Enter}');
    expect(sessionFolder('s1')).toBe(`${ROOT}/src/stories`);
  });

  it('the switcher offers this Session, Default Workspace, Gian Workspaces, Pinned, Recent and Open Folder…; Host gates unserved folders', async () => {
    const user = userEvent.setup();
    updateV08Prefs(prefs => ({ ...prefs, pinnedFolders: ['/Users/me/Design/0.8 mockups'] }));
    setSessionSide('s1', 'file');
    render(<Frame folderNav={nav()} />);
    // Until the Host has answered once, nobody knows that it can't.
    await user.click(screen.getByTestId('s8-folder-switch'));
    await user.click(screen.getByTestId('s8-place-default'));
    expect(await screen.findByTestId('s8-folder-gated')).toHaveTextContent('needs a newer Gian Host');
    await user.click(screen.getByTestId('s8-folder-home'));
    await user.click(screen.getByTestId('s8-folder-switch'));
    const menu = screen.getByTestId('s8-switcher');
    expect(within(menu).getByTestId('s8-place-session')).toHaveTextContent('This session · acme-web');
    expect(within(menu).getByTestId('s8-place-session')).toHaveAttribute('aria-checked', 'true');
    expect(within(menu).getByTestId('s8-place-default')).toHaveTextContent('~/Workspace · set in Settings › General');
    expect(within(menu).getByTestId('s8-place-default')).toBeDisabled();
    expect(within(menu).getByTestId('s8-place-pin-/Users/me/Design/0.8 mockups')).toBeDisabled();
    expect(within(menu).getByRole('status')).toHaveTextContent('needs a newer Gian Host');
    // The Session's own workspace isn't repeated; another served one is live.
    expect(within(menu).queryByTestId('s8-place-ws-acme')).toBeNull();
    expect(within(menu).getByTestId('s8-open-folder')).toBeDisabled();
    await user.click(within(menu).getByTestId('s8-place-ws-infra'));
    expect(sessionFolder('s1')).toBe('/Users/me/code/infra');
    expect(recentFolders()).toEqual(['/Users/me/code/infra', '/Users/me/Workspace']);
  });

  it('with the folder capability (fixture adapter) any folder lists; Open Folder… goes to the picked folder and it joins Recent', async () => {
    const user = userEvent.setup();
    configureFolderApi(createMockFolderApi({
      '/Users/me/Workspace': ['notes/', 'todo.md'],
      '/Users/me/Downloads': ['playwright-report.zip', 'Screenshot.png'],
    }));
    const pick = vi.fn(async () => '/Users/me/Downloads');
    setSessionSide('s1', 'file');
    render(<Frame folderNav={nav({ onPickFolder: pick })} />);
    await user.click(screen.getByTestId('s8-folder-switch'));
    expect(within(screen.getByTestId('s8-switcher')).queryByRole('status')).toBeNull();
    await user.click(screen.getByTestId('s8-place-default'));
    expect(await screen.findByTestId('s8-folder-entry-todo.md')).toBeInTheDocument();

    await user.click(screen.getByTestId('s8-folder-switch'));
    await user.click(screen.getByTestId('s8-open-folder'));
    expect(pick).toHaveBeenCalled();
    expect(await screen.findByTestId('s8-folder-entry-playwright-report.zip')).toBeInTheDocument();
    expect(recentFolders()).toEqual(['/Users/me/Downloads', '/Users/me/Workspace']);
    await user.click(screen.getByTestId('s8-folder-switch'));
    expect(screen.getByTestId('s8-place-recent-/Users/me/Downloads')).toHaveAttribute('aria-checked', 'true');
  });

  it('resolves a path to the deepest served working tree', () => {
    const trees = [{ id: 'a', path: '/r' }, { id: 'b', path: '/r/sub/' }];
    expect(resolveInTrees('/r/x', trees)).toEqual({ treeId: 'a', rel: 'x' });
    expect(resolveInTrees('/r/sub/y', trees)).toEqual({ treeId: 'b', rel: 'y' });
    expect(resolveInTrees('/r/sub', trees)).toEqual({ treeId: 'b', rel: '' });
    expect(resolveInTrees('/rx', trees)).toBeNull();
  });
});

describe('Settings › General is consumed (M10.2)', () => {
  it('Open at launch picks IM or Bots & Sessions; Last view keeps the stored layout', () => {
    const stored: IdeLayout = { ...initialIdeLayout(), view: 'files', over: ['settings'] };
    stored.sidebar = { ...stored.sidebar, collapsed: true };
    expect(applyStartView(stored, 'last')).toBe(stored);
    expect(applyStartView(stored, 'im')).toMatchObject({ view: 'im', over: [], sidebar: { collapsed: false } });
    expect(applyStartView(stored, 'bots')).toMatchObject({ view: 'bots', over: [], sidebar: { collapsed: false } });
  });
});
