/** Files over a made-up disk (harness/local-files.ts), for its tests. */
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { vi } from 'vitest';
import { fakeLocalFiles, type FakeFolder, type FakeLocalFiles } from '../harness/local-files.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { FilesActions, FilesView, type FilesOptions } from '../src/files/FilesView.js';
import { filesTree } from '../src/files/files-tree.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { __resetFolderNavForTests } from '../src/panels8/folder-nav.js';
import { resetV08Prefs } from '../src/settings/prefs-adapter.js';
import { renderWithOperations } from './operation-test-utils.js';
import { mockFetch } from './setup.js';

export const HOME = '/Users/owner';
/** A disk is shared by the parts of a test, as it is by two starts of Gian. */
export let disk: FakeLocalFiles;
export const setDisk = (next: FakeLocalFiles) => { disk = next; };
export const onOpenFile = vi.fn();
export const onNewSession = vi.fn();
export const tree = { id: 'ws:shop', path: `${HOME}/Work/shop` };
/** Requests other than those for local folders. */
export let others: string[] = [];

export function resetFiles(): void {
  localStorage.clear();
  filesTree.resetForTests();
  __resetFolderNavForTests();
  __resetFeedback();
  resetV08Prefs();
  onOpenFile.mockReset();
  onNewSession.mockReset();
  delete (window as { gianDesktop?: unknown }).gianDesktop;
}

/** Starts Files on a made-up disk. A second one in a test is after a restart. */
export function open(files: FakeFolder | null = null, options: Partial<FilesOptions> = {}, front: string | null = null) {
  if (files) disk = fakeLocalFiles(files, HOME);
  others = [];
  mockFetch(async (input, init) => {
    const local = await disk.respond(String(input), init?.signal);
    if (local) return new Response(JSON.stringify(local.body), { status: local.status });
    others.push(String(input));
    if (String(input).startsWith('/api/working_trees/ws%3Ashop/tree?path=')) return new Response(JSON.stringify([{ name: 'src', type: 'dir', path: 'src' }, { name: 'README.md', type: 'file', path: 'README.md' }]));
    if (String(input).endsWith('/files')) return new Response(JSON.stringify({ files: ['README.md', 'src/cart.ts'] }));
    return new Response(JSON.stringify({ ok: true }));
  });
  let put!: (next: Partial<FilesOptions> & { front?: string | null }) => void;
  function App() {
    const [state, setState] = useState({ hidden: false, ignored: false, reveal: false, openOn: 'single-click' as const, ...options, front });
    put = next => setState(old => ({ ...old, ...next }) as typeof old);
    return (
      <LocaleProvider locale="en"><ContextMenuProvider>
        <FilesActions front={state.front} hidden={state.hidden} onHidden={hidden => put({ hidden })} onSettings={vi.fn()} />
        <FilesView nav={{ defaultWorkspace: null, workspaces: [{ id: 'shop', name: 'shop', path: tree.path }], trees: [tree] }} options={state} front={state.front}
                   onOpenFile={onOpenFile} onNewSession={onNewSession} />
      </ContextMenuProvider></LocaleProvider>
    );
  }
  const view = renderWithOperations(<App />);
  return { ...view, user: userEvent.setup(), put: (next: Parameters<typeof put>[0]) => act(() => put(next)) };
}
/** Quits: what is stored is all that is left. */
export function quit(view: { unmount: () => void }): void { view.unmount(); filesTree.saveNow(); filesTree.resetForTests(); disk.asked = []; }


export const rows = () => [...document.querySelectorAll<HTMLElement>('.ft-row')].map(row => `${'  '.repeat(Number(row.getAttribute('aria-level')) - 1)}${row.querySelector('.ft-name')!.textContent}`);
/** A row by its name. */
export const row = (name: string) => screen.findByRole('treeitem', { name });
export const lists = () => disk.asked.filter(item => item.startsWith('list ')).map(item => item.slice(5).replace(HOME, '~'));
export const toasts = () => getSnapshot().toasts.map(toast => toast.message);
export const labels = () => [...screen.getByRole('menu').querySelectorAll('[role^="menuitem"]')].map(item => item.textContent);
