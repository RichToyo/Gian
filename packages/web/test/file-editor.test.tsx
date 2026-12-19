/**
 * M5 Files and the editor: a working-tree file as a tab (Monaco, here a
 * stand-in textarea), Markdown / HTML / SVG in Preview with Source |
 * Preview, the unsaved mark, ⌘S through the Host's write API (refusing a
 * file changed on disk), the Save / Don't save / Cancel prompt, and the
 * workspace and worktree pickers shared by the Files, Changes and History
 * views.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Workspace } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { FileEditorTab, textSha256 } from '../src/editor/FileEditorTab.js';
import { UnsavedChangesDialog } from '../src/editor/UnsavedChangesDialog.js';
import { FilesView, readFilesPick, writeFilesPick, type FilesPage } from '../src/components/shell/FilesView.js';
import { isTabDirty, saveDirtyTab } from '../src/workbench/dirty-tabs.js';
import { makeTab, tabKey, type TabRef } from '../src/workbench/model.js';
import type { WorkingTree } from '../src/api.js';
import { mockFetch } from './setup.js';
import { __resetChangesDiffForTests } from '../src/controllers/use-changes-diff.js';
import { renderWithOperations } from './operation-test-utils.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';

// Monaco does not run in jsdom: a textarea stands in for it.
vi.mock('../src/editor/CodeEditor.js', () => ({
  CodeEditor: ({ value, onChange, onSave, path }: { value: string; onChange: (text: string) => void; onSave: () => void; path: string }) => (
    <textarea
      data-testid="code-editor"
      aria-label={path}
      defaultValue={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.metaKey && event.key === 's') { event.preventDefault(); event.stopPropagation(); onSave(); }
      }}
    />
  ),
}));

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function installFiles(files: Record<string, string>, puts: Array<Record<string, unknown>>, options: { conflict?: boolean } = {}) {
  mockFetch(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const match = /\/api\/working_trees\/([^/]+)\/file(?:\?path=(.*))?$/.exec(url);
    if (match && method === 'GET') {
      const path = decodeURIComponent(match[2] ?? '');
      const content = files[path];
      if (content === undefined) return new Response(JSON.stringify({ error: 'file not found' }), { status: 404 });
      return new Response(JSON.stringify({ path, size: content.length, content }));
    }
    if (match && method === 'PUT') {
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      puts.push(body);
      if (options.conflict && body.base_sha256) return new Response(JSON.stringify({ error: 'file changed on disk' }), { status: 409 });
      files[String(body.path)] = String(body.content);
      return new Response(JSON.stringify({ path: body.path, size: 1, sha256: sha(String(body.content)), mtime_ms: 1 }));
    }
    return new Response('{}', { status: 404 });
  });
}

function renderEditor(path: string, onEdited = vi.fn()) {
  renderWithOperations(
    <LocaleProvider locale="en">
      <FileEditorTab tabId={`file:ws:1:${path}`} workingTreeId="ws:1" path={path} onEdited={onEdited} />
    </LocaleProvider>,
  );
  return onEdited;
}

describe('file tabs', () => {
  it('shows a bundle without reading or launching it and routes explicit actions', async () => {
    const calls: unknown[] = [];
    mockFetch(async (_, init) => {
      calls.push(JSON.parse(String(init?.body ?? 'null')));
      return new Response('{"ok":true}');
    });
    renderWithOperations(
      <LocaleProvider locale="en">
        <FileEditorTab tabId="preview:test" workingTreeId="ws:1" rootPath="/work" path="Demo.app" />
      </LocaleProvider>,
    );
    expect(screen.getByText('Demo.app')).toBeTruthy();
    expect(screen.getByText('/work/Demo.app')).toBeTruthy();
    expect(screen.getByText(/can't be previewed/)).toBeTruthy();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByText('Reveal in Finder'));
    await waitFor(() => expect(calls).toEqual([{ path: 'Demo.app', builtin: 'finder' }]));
    fireEvent.click(screen.getAllByTitle('Open')[0]!);
    await waitFor(() => expect(calls[1]).toEqual({ path: 'Demo.app', builtin: 'default' }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      fireEvent.click(screen.getByText('Copy path'));
      expect(writeText).toHaveBeenCalledWith('/work/Demo.app');
      await screen.findByText('Copied');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keep a working tree file by tree and path, so it comes back after a restart', () => {
    const ref: TabRef = { kind: 'file', workingTreeId: 'ws:1', path: 'src/guard.ts' };
    expect(tabKey(ref)).toBe('file:ws:1:src/guard.ts');
    expect(makeTab(ref).id).toBe('file:ws:1:src/guard.ts');
  });

  it('hashes the loaded text the way the Host does', async () => {
    expect(await textSha256('héllo\n')).toBe(sha('héllo\n'));
  });
});

describe('FileEditorTab', () => {
  it('edits code, marks the tab unsaved, pins it, and saves on ⌘S through the Host', async () => {
    const puts: Array<Record<string, unknown>> = [];
    installFiles({ 'src/guard.ts': 'export const a = 1;\n' }, puts);
    const onEdited = renderEditor('src/guard.ts');
    const editor = await screen.findByTestId('code-editor');
    expect(screen.getByText('TypeScript')).toBeInTheDocument();
    expect(screen.queryByTestId('file-mode-preview')).toBeNull();

    fireEvent.change(editor, { target: { value: 'export const a = 2;\n' } });
    expect(onEdited).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(isTabDirty('file:ws:1:src/guard.ts')).toBe(true));

    fireEvent.keyDown(editor, { key: 's', metaKey: true });
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ path: 'src/guard.ts', content: 'export const a = 2;\n', base_sha256: sha('export const a = 1;\n') });
    expect(await screen.findByTestId('file-saved')).toHaveTextContent('Saved');
    await waitFor(() => expect(isTabDirty('file:ws:1:src/guard.ts')).toBe(false));
  });

  it('refuses to overwrite a file changed on disk; Overwrite saves anyway', async () => {
    const puts: Array<Record<string, unknown>> = [];
    installFiles({ 'a.ts': 'one' }, puts, { conflict: true });
    renderEditor('a.ts');
    const editor = await screen.findByTestId('code-editor');
    fireEvent.change(editor, { target: { value: 'two' } });
    fireEvent.keyDown(editor, { key: 's', metaKey: true });
    expect(await screen.findByTestId('file-conflict')).toHaveTextContent('changed on disk');
    expect(isTabDirty('file:ws:1:a.ts')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({ path: 'a.ts', content: 'two' });
    await waitFor(() => expect(isTabDirty('file:ws:1:a.ts')).toBe(false));
  });

  it('opens Markdown in Preview, re-rendered from the edited Source', async () => {
    installFiles({ 'README.md': '# Hello\n' }, []);
    renderEditor('README.md');
    expect(await screen.findByRole('heading', { name: 'Hello' })).toBeInTheDocument();
    expect(screen.getByTestId('file-mode-preview')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('file-mode-source'));
    fireEvent.change(screen.getByTestId('code-editor'), { target: { value: '# Changed\n' } });
    fireEvent.click(screen.getByTestId('file-mode-preview'));
    expect(screen.getByRole('heading', { name: 'Changed' })).toBeInTheDocument();
  });

  it('previews HTML in a sandbox that runs no scripts, and SVG as an image', async () => {
    installFiles({ 'page.html': '<h1>Hi</h1><script>alert(1)</script>', 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>' }, []);
    renderEditor('page.html');
    const frame = await screen.findByTitle('HTML preview');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('');
    renderEditor('logo.svg');
    await waitFor(() => expect(document.querySelector('.file-svg img')).not.toBeNull());
    expect(document.querySelector('.file-svg img')!.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
  });

  it('lets the close prompt save a dirty file (saveDirtyTab)', async () => {
    const puts: Array<Record<string, unknown>> = [];
    installFiles({ 'b.ts': 'x' }, puts);
    renderEditor('b.ts');
    fireEvent.change(await screen.findByTestId('code-editor'), { target: { value: 'y' } });
    await waitFor(() => expect(isTabDirty('file:ws:1:b.ts')).toBe(true));
    let saved = false;
    await act(async () => { saved = await saveDirtyTab('file:ws:1:b.ts'); });
    expect(saved).toBe(true);
    expect(puts[0]).toMatchObject({ path: 'b.ts', content: 'y' });
  });
});

describe('UnsavedChangesDialog', () => {
  it('asks to save one file: Save / Don\'t save / Cancel, Enter saves, ⌘D does not', async () => {
    const onSave = vi.fn(async () => true);
    const onDontSave = vi.fn();
    const onCancel = vi.fn();
    render(<LocaleProvider locale="en"><UnsavedChangesDialog names={['guard.ts']} onSave={onSave} onDontSave={onDontSave} onCancel={onCancel} /></LocaleProvider>);
    expect(screen.getByRole('dialog', { name: 'Save changes to guard.ts?' })).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-save')).toHaveTextContent('Save');
    fireEvent.keyDown(document, { key: 'd', metaKey: true });
    expect(onDontSave).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Enter' });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('unsaved-cancel'));
    expect(onCancel).toHaveBeenCalled();
  });

  it('lists several files once, with Save all', () => {
    render(<LocaleProvider locale="en"><UnsavedChangesDialog names={['a.ts', 'b.md']} onSave={async () => true} onDontSave={vi.fn()} onCancel={vi.fn()} /></LocaleProvider>);
    expect(screen.getByRole('dialog', { name: 'Save changes to 2 files?' })).toBeInTheDocument();
    expect(screen.getByText('a.ts')).toBeInTheDocument();
    expect(screen.getByText('b.md')).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-save')).toHaveTextContent('Save all');
  });
});

describe('Files view pickers', () => {
  const workspaces = [
    { id: 'w1', name: 'gian-app' },
    { id: 'w2', name: 'gian-remote' },
  ] as Workspace[];
  const trees = [
    { id: 'ws:w1', kind: 'workspace', label: 'gian-app', path: '/r/gian-app', branch: 'main', workspace_id: 'w1', workspace_name: 'gian-app', session_id: null, session_name: null },
    { id: 'wt:s1', kind: 'worktree', label: 'fix-login', path: '/r/wt/fix-login', branch: 'fix/login', workspace_id: 'w1', workspace_name: 'gian-app', session_id: 's1', session_name: 'Fix' },
    { id: 'ws:w2', kind: 'workspace', label: 'gian-remote', path: '/r/gian-remote', branch: 'main', workspace_id: 'w2', workspace_name: 'gian-remote', session_id: null, session_name: null },
  ] as WorkingTree[];

  const requested: string[] = [];
  const emptyHistory = {
    items: [], nextCursor: null, snapshot: null, currentRef: null, headSha: null,
    selectedRef: 'HEAD', availableRefs: [], availableAuthors: [],
  };
  const treeUrl = (id: string, what: string) => `/api/working_trees/${encodeURIComponent(id)}/${what}`;

  function renderView(
    onPick = vi.fn(),
    pick: { workspaceId: string; workingTreeId: string } | null = null,
    repo: { onNewWorkspace?: () => void; onEditWorkspace?: (workspace: Workspace) => void } = {},
    page: FilesPage = 'files',
  ) {
    // Lists answer empty; History needs its page shape.
    requested.length = 0;
    mockFetch(async input => {
      const url = String(input);
      requested.push(url);
      return new Response(url.includes('/history') ? JSON.stringify(emptyHistory) : '[]');
    });
    renderWithOperations(
      <LocaleProvider locale="en">
        <ContextMenuProvider>
        <FilesView
          {...repo}
          page={page}
          workingTreeId="wt:s1"
          workingTrees={trees}
          revealFile={null}
          activeSessionId="s1"
          selectedCommitSha={null}
          onOpenFile={vi.fn()}
          onOpenCommit={vi.fn()}
          canCommit
          onComposePrompt={vi.fn()}
          workspaces={workspaces}
          pick={pick}
          onPick={onPick}
        />
        </ContextMenuProvider>
      </LocaleProvider>,
    );
    return onPick;
  }

  it('follows the focused conversation until a workspace is picked by hand', () => {
    const onPick = renderView();
    const workspace = screen.getByTestId('files-pick-workspace') as HTMLSelectElement;
    expect(workspace.value).toBe('');
    expect(workspace.selectedOptions[0]!.textContent).toBe('Follow the focused chat · gian-app');
    expect((screen.getByTestId('files-pick-worktree') as HTMLSelectElement).value).toBe('wt:s1');
    fireEvent.change(workspace, { target: { value: 'w2' } });
    expect(onPick).toHaveBeenLastCalledWith({ workspaceId: 'w2', workingTreeId: 'ws:w2' });
  });

  it('offers the picked workspace\'s worktrees', () => {
    const onPick = renderView(vi.fn(), { workspaceId: 'w1', workingTreeId: 'ws:w1' });
    const tree = screen.getByTestId('files-pick-worktree') as HTMLSelectElement;
    expect(Array.from(tree.options).map(option => option.value)).toEqual(['ws:w1', 'wt:s1']);
    fireEvent.change(tree, { target: { value: 'wt:s1' } });
    expect(onPick).toHaveBeenLastCalledWith({ workspaceId: 'w1', workingTreeId: 'wt:s1' });
    fireEvent.change(screen.getByTestId('files-pick-workspace'), { target: { value: '' } });
    expect(onPick).toHaveBeenLastCalledWith(null);
  });

  it('holds the repo menu: New repo…, and Edit / Reveal / Remove for the repo shown', async () => {
    __resetFeedback();
    const onNewWorkspace = vi.fn();
    const onEditWorkspace = vi.fn();
    renderView(vi.fn(), null, { onNewWorkspace, onEditWorkspace });
    const calls: Array<{ url: string; method: string }> = [];
    mockFetch(async (input, init) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    fireEvent.click(screen.getByTestId('files-repo-menu'));
    fireEvent.click(await screen.findByTestId('ctx-repo-new'));
    expect(onNewWorkspace).toHaveBeenCalledTimes(1);

    // The repo shown follows the focused conversation (gian-app).
    fireEvent.click(screen.getByTestId('files-repo-menu'));
    fireEvent.click(await screen.findByTestId('ctx-repo-edit'));
    expect(onEditWorkspace).toHaveBeenCalledWith(workspaces[0]);

    fireEvent.click(screen.getByTestId('files-repo-menu'));
    fireEvent.click(await screen.findByTestId('ctx-repo-reveal'));
    await waitFor(() => expect(calls.some(call =>
      call.method === 'POST' && call.url === `/api/working_trees/${encodeURIComponent('ws:w1')}/reveal`)).toBe(true));

    // Remove waits for the danger confirm.
    fireEvent.click(screen.getByTestId('files-repo-menu'));
    fireEvent.click(await screen.findByTestId('ctx-repo-remove'));
    expect(calls.some(call => call.method === 'DELETE')).toBe(false);
    act(() => resolveConfirm(getSnapshot().confirms[0]!.id, true));
    await waitFor(() => expect(calls.some(call =>
      call.method === 'DELETE' && call.url === '/api/workspaces/w1')).toBe(true));
  });

  it('Files, Changes and History are separate views: no page switch; the pickers stay, the repo menu is Files only', () => {
    const repo = { onNewWorkspace: vi.fn(), onEditWorkspace: vi.fn() };
    for (const [page, title] of [['files', 'Files'], ['changes', 'Changes'], ['history', 'History']] as const) {
      renderView(vi.fn(), null, repo, page);
      const view = screen.getByTestId(`${page}-view`);
      expect(view.querySelector('.side-head-title')).toHaveTextContent(title);
      expect(screen.queryByRole('tablist')).toBeNull();
      expect(screen.queryByTestId('files-page-changes')).toBeNull();
      expect(screen.getByTestId('files-pick-workspace')).toBeInTheDocument();
      expect(screen.queryByTestId('files-repo-menu') !== null).toBe(page === 'files');
      cleanup();
    }
  });

  it('shows the picked tree in Changes; git actions stay with the focused conversation\'s own tree', async () => {
    __resetChangesDiffForTests();
    renderView(vi.fn(), null, {}, 'changes');
    await waitFor(() => expect(requested.some(url => url.startsWith(treeUrl('wt:s1', 'changed')))).toBe(true));
    expect(screen.getByRole('button', { name: /Commit or push/ })).toBeEnabled();
    cleanup();

    renderView(vi.fn(), { workspaceId: 'w2', workingTreeId: 'ws:w2' }, {}, 'changes');
    await waitFor(() => expect(requested.some(url => url.startsWith(treeUrl('ws:w2', 'changed')))).toBe(true));
    expect(requested.some(url => url.includes(encodeURIComponent('wt:s1')))).toBe(false);
    const commit = screen.getByRole('button', { name: /Commit or push/ });
    expect(commit).toBeDisabled();
    expect(commit).toHaveAttribute('title', 'Open a session in this working tree to run git actions');
    expect(screen.getByRole('button', { name: 'Attach diff' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create PR' })).toBeDisabled();
  });

  it('shows the picked tree\'s commits in History', async () => {
    renderView(vi.fn(), { workspaceId: 'w2', workingTreeId: 'ws:w2' }, {}, 'history');
    await waitFor(() => expect(requested.some(url => url.startsWith(treeUrl('ws:w2', 'history')))).toBe(true));
    expect(requested.some(url => url.includes(encodeURIComponent('wt:s1')))).toBe(false);
  });

  it('remembers the pick', () => {
    writeFilesPick({ workspaceId: 'w2', workingTreeId: 'ws:w2' });
    expect(readFilesPick()).toEqual({ workspaceId: 'w2', workingTreeId: 'ws:w2' });
    writeFilesPick(null);
    expect(readFilesPick()).toBeNull();
  });
});
