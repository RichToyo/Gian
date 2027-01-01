/**
 * The rail's Files (v0.8.4): one folder of this Mac as a tree. What it shows
 * and reads, how it is worked with the mouse and the keys, what is there again
 * after a restart, and what it says when a folder can't be read.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeLocalFiles, type FakeFolder } from '../harness/local-files.js';
import { getSnapshot } from '../src/feedback.js';
import { showInFiles } from '../src/files/FilesView.js';
import { filesTree } from '../src/files/files-tree.js';
import { EN } from '../src/i18n/en.js';
import { recentFolders } from '../src/panels8/folder-nav.js';
import { HOME, disk, labels, lists, onNewSession, onOpenFile, open, others, quit, resetFiles, row, rows, setDisk, toasts, tree } from './files-on-disk.js';
import { tipOf } from './ui.js';

const FILES = (): FakeFolder => ({
  Work: { shop: { src: { 'app.ts': '', 'cart.ts': '' }, 'README.md': '' }, Zoo: {} },
  Documents: { 'plan.md': '' },
  empty: {},
  'part 10.csv': '', 'part 2.csv': '', 'Notes.txt': '',
  'Paint.app': { package: true },
  '.secret': '',
});
const menuOf = async (user: ReturnType<typeof userEvent.setup>, name: string) => user.pointer({ keys: '[MouseRight]', target: await row(name) });

beforeEach(resetFiles);

describe('the tree', () => {
  it('starts in the home folder: one row that says where, one field, then folders and files as in Finder', async () => {
    open(FILES());
    await row('Work');
    expect(rows()).toEqual(['Documents', 'empty', 'Work', 'Notes.txt', 'Paint.app', 'part 2.csv', 'part 10.csv']);
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent('~');
    expect([...screen.getByTestId('files-view').children].map(part => part.className)).toEqual(['s8-folder', 'ui-input ui-input-sm ui-input-box ft-search', 'side-list side-scroll ft-scroll']);
  });

  it('reads a folder when it is opened, and nothing for a closed one', async () => {
    const { user } = open(FILES());
    await row('Work');
    expect(disk.asked).toEqual(['roots', `list ${HOME}`]);
    await user.click(await row('Work'));
    await row('shop');
    expect(rows().slice(2, 5)).toEqual(['Work', '  shop', '  Zoo']);
    expect(lists()).toEqual(['~', '~/Work']);
    await user.click(await row('Work'));
    expect(rows()).not.toContain('  shop');
    expect(lists()).toEqual(['~', '~/Work']);
    expect(others).toEqual([]);
  });

  it('shows hidden files only when asked, from its menu', async () => {
    const { user } = open(FILES());
    await row('Work');
    expect(rows()).not.toContain('.secret');
    await user.click(screen.getByTestId('files-menu'));
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Show hidden files' }));
    await row('.secret');
    await user.click(screen.getByTestId('files-menu'));
    expect(screen.getByRole('menuitemcheckbox', { name: 'Show hidden files' })).toBeChecked();
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Show hidden files' }));
    await waitFor(() => expect(rows()).not.toContain('.secret'));
  });

  it('draws the rows on screen of a folder with 10,000 entries, and all of them can be reached', async () => {
    open(Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`photo ${index + 1}.jpg`, ''])));
    await row('photo 1.jpg');
    await waitFor(() => expect(screen.getByTestId('files-tree').style.height).toBe('280000px'));
    expect(document.querySelectorAll('.ft-row').length).toBeLessThan(60);
    expect(await row('photo 1.jpg')).toHaveAttribute('aria-setsize', '10000');
    const box = screen.getByTestId('files-scroll');
    box.scrollTop = 280_000 - 600;
    fireEvent.scroll(box);
    expect(await row('photo 10000.jpg')).toHaveAttribute('aria-posinset', '10000');
    expect(document.querySelectorAll('.ft-row').length).toBeLessThan(60);
  });

  it('gets the rest of an even larger folder when its last row comes into view', async () => {
    const files = Object.fromEntries(Array.from({ length: 12_600 }, (_, index) => [`f${index + 1}`, '']));
    setDisk(fakeLocalFiles(files, HOME));
    disk.pageSize = 2000;
    open();
    await waitFor(() => expect(filesTree.get().folders.get(HOME)).toMatchObject({ reading: false, cursor: '10000' }));
    const box = screen.getByTestId('files-scroll');
    box.scrollTop = 10_000 * 28;
    fireEvent.scroll(box);
    await waitFor(() => expect(filesTree.get().folders.get(HOME)).toMatchObject({ reading: false, cursor: '' }));
    expect(filesTree.get().folders.get(HOME)!.entries).toHaveLength(12_600);
  });

  it('shows the first page of a large folder before the last one is there', async () => {
    setDisk(fakeLocalFiles(Object.fromEntries(Array.from({ length: 1200 }, (_, index) => [`f${index + 1}`, ''])), HOME));
    let gate: (() => void) | null = null;
    const respond = disk.respond;
    disk.respond = (url, signal) => (url.includes('cursor=500') ? new Promise(resolve => { gate = () => { void respond(url, signal)!.then(resolve); }; }) : respond(url, signal));
    open();
    await row('f1');
    expect(filesTree.rows()).toHaveLength(501);
    await act(async () => gate!());
    await waitFor(() => expect(filesTree.rows()).toHaveLength(1200));
  });
});

describe('what it keeps', () => {
  it('after a restart: the folder on top, the open folders, the place and what was selected', async () => {
    const files = { ...FILES(), Work: { shop: { src: Object.fromEntries(Array.from({ length: 90 }, (_, index) => [`f${index + 1}.ts`, ''])), 'README.md': '' }, Zoo: {} } };
    const first = open(files);
    await first.user.click(await row('Work'));
    await first.user.pointer({ keys: '[MouseRight]', target: await row('shop') });
    await first.user.click(await screen.findByRole('menuitem', { name: 'Show only this folder' }));
    await first.user.click(await row('src'));
    await row('f1.ts');
    const box = screen.getByTestId('files-scroll');
    fireEvent.wheel(box);
    box.scrollTop = 1400;
    fireEvent.scroll(box);
    await first.user.click(await row('f55.ts'));
    quit(first);

    open();
    expect((await row('f55.ts')).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('files-scroll').scrollTop).toBe(1400);
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent('~/Work/shop');
    expect(lists()).toEqual(['~/Work/shop', '~/Work/shop/src']);
  });

  it('starts as new when what is stored is damaged', async () => {
    for (const damage of ['{', '[]', 'null', '{"root":7,"open":"x","selected":{},"scrollTop":"far"}']) {
      localStorage.setItem('gian.files.tree.v1', damage);
      filesTree.resetForTests();
      const view = open(FILES());
      await row('Work');
      expect(screen.getByTestId('s8-crumbs')).toHaveTextContent('~');
      view.unmount();
    }
  });

  it('forgets an open folder that is gone', async () => {
    const { user } = open(FILES());
    await user.click(await row('Work'));
    await user.click(await row('shop'));
    await row('src');
    delete disk.files.Work;
    await user.click(screen.getByTestId('files-reload'));
    await waitFor(() => expect(rows()).not.toContain('Work'));
    expect([...filesTree.get().open]).toEqual([]);
    disk.files.Work = { shop: {} };
    await user.click(screen.getByTestId('files-reload'));
    expect(await row('Work')).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('it is up to date', () => {
  it('when the window comes back: it reads what is on screen, and an open folder only if something changed in it', async () => {
    const { user } = open(FILES());
    await user.click(await row('Work'));
    await user.click(await row('empty'));
    await row('shop');
    disk.asked = [];
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(filesTree.get().folders.get(HOME)!.reading).toBe(false));
    expect(lists()).toEqual(['~']);
    (disk.files.Work as FakeFolder)['new.md'] = '';
    act(() => { window.dispatchEvent(new Event('focus')); });
    await row('new.md');
    expect(lists()).toEqual(['~', '~', '~/Work']);
  });

  it('with the reload button, all that is open; what was there stays until the new list is', async () => {
    const { user } = open(FILES());
    await user.click(await row('Work'));
    await row('shop');
    disk.asked = [];
    disk.files['late.md'] = '';
    disk.delay = () => 30;
    await user.click(screen.getByTestId('files-reload'));
    expect(rows()).toContain('  shop');
    expect(screen.getByTestId('files-tree')).toHaveAttribute('aria-busy', 'true');
    await row('late.md');
    await waitFor(() => expect(lists()).toEqual(['~', '~/Work']));
  });

  it('and has no timer that looks by itself', async () => {
    open(FILES());
    await row('Work');
    disk.asked = [];
    vi.useFakeTimers();
    try { act(() => { vi.advanceTimersByTime(600_000); }); } finally { vi.useRealTimers(); }
    expect(disk.asked).toEqual([]);
  });

  it('asks again when the Host is busy', async () => {
    setDisk(fakeLocalFiles(FILES(), HOME));
    const respond = disk.respond;
    let busy = 2;
    disk.respond = (url, signal) => (url.includes('/list?') && busy-- > 0 ? Promise.resolve({ status: 429, body: { error: 'busy' } }) : respond(url, signal));
    open();
    await row('Work');
    expect(busy).toBeLessThan(0);
  });
});

describe('packages and links', () => {
  it('a package is one entry: nothing opens or reads what is in it', async () => {
    const { user } = open(FILES());
    const app = await row('Paint.app');
    expect(app).not.toHaveAttribute('aria-expanded');
    await user.click(app);
    expect(onOpenFile).toHaveBeenLastCalledWith(`${HOME}/Paint.app`, expect.anything());
    expect(lists()).toEqual(['~']);
  });

  it('a link shows where it leads and takes you there, inside the tree or by changing the folder on top', async () => {
    const { user } = open({ ...FILES(), now: { link: 'Work/shop' }, up: { link: '/Users' }, read: { link: './Work/shop/README.md', dir: false } });
    const link = await screen.findByRole('treeitem', { name: 'now, Link to Work/shop' });
    expect([link.getAttribute('aria-expanded'), tipOf(link)]).toEqual([null, `${HOME}/now\nLink to Work/shop`]);
    await user.click(link);
    expect(await row('README.md')).toBeInTheDocument();
    expect(await row('shop')).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('treeitem', { name: /^read/ }));
    expect(onOpenFile).toHaveBeenLastCalledWith(`${HOME}/Work/shop/README.md`, expect.anything());
    await user.click(screen.getByRole('treeitem', { name: /^up/ }));
    await waitFor(() => expect(filesTree.get().root).toBe('/Users'));
  });

  it('a link in a circle has no end to fall into, and one that leads nowhere says so', async () => {
    const { user } = open({ Work: { again: { link: '..' } }, gone: { link: 'nowhere' }, broken: { link: null as unknown as string } });
    await user.click(await row('Work'));
    await user.click(await screen.findByRole('treeitem', { name: /^again/ }));
    await waitFor(() => expect(filesTree.get().open.size).toBe(1));
    expect(rows()).toEqual(['Work', '  again', 'broken', 'gone']);
    await user.click(screen.getByRole('treeitem', { name: /^gone/ }));
    await waitFor(() => expect(toasts()).toEqual(['gone is a link to something that is no longer there.']));
    await user.click(screen.getByRole('treeitem', { name: /^broken/ }));
    expect(toasts()).toContain('broken is a link to something that is no longer there.');
    expect(onOpenFile).not.toHaveBeenCalled();
  });
});

describe('opening', () => {
  it('a click shows the file, and a double click does the same', async () => {
    const { user } = open(FILES());
    await user.click(await row('Notes.txt'));
    expect(onOpenFile.mock.calls.map(call => call[0])).toEqual([`${HOME}/Notes.txt`]);
    await user.dblClick(await row('Notes.txt'));
    // Every one of them asks for the same tab.
    expect(new Set(onOpenFile.mock.calls.map(call => JSON.stringify(call))).size).toBe(1);
    expect(await row('Notes.txt')).toHaveAttribute('aria-selected', 'true');
  });

  it('set to a double click, one click only selects', async () => {
    const { user } = open(FILES(), { openOn: 'double-click' });
    await user.click(await row('Notes.txt'));
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(await row('Notes.txt')).toHaveAttribute('aria-selected', 'true');
    await user.dblClick(await row('part 2.csv'));
    expect(onOpenFile.mock.calls.map(call => call[0])).toEqual([`${HOME}/part 2.csv`]);
    // The keys open it either way.
    await user.keyboard('{Enter}');
    expect(onOpenFile).toHaveBeenCalledTimes(2);
  });

  it('works with the keys alone, with one stop for Tab', async () => {
    const { user } = open(FILES());
    await row('Work');
    screen.getByTestId('files-search').focus();
    await user.tab();
    const at = () => (document.activeElement as HTMLElement).dataset.path?.replace(HOME, '~');
    expect(at()).toBe('~/Documents');
    expect(document.querySelectorAll('.ft-row[tabindex="0"]')).toHaveLength(1);
    const keys = async (text: string) => { await user.keyboard(text); return at(); };
    expect(await keys('{ArrowDown}{ArrowDown}')).toBe('~/Work');
    await user.keyboard('{ArrowRight}');
    await row('shop');
    expect(await keys('{ArrowRight}')).toBe('~/Work/shop');
    await user.keyboard('{Enter}');
    await row('src');
    expect(await keys('{ArrowDown}{ArrowDown}')).toBe('~/Work/shop/README.md');
    await user.keyboard('{Enter}');
    expect(onOpenFile.mock.calls.map(call => call[0])).toEqual([`${HOME}/Work/shop/README.md`]);
    expect(await keys('{ArrowLeft}')).toBe('~/Work/shop');
    expect(await keys('{ArrowLeft}')).toBe('~/Work/shop');
    expect(await row('shop')).toHaveAttribute('aria-expanded', 'false');
    expect(await keys('{End}')).toBe('~/part 10.csv');
    expect(await keys('{Home}')).toBe('~/Documents');
    expect(await keys('pa')).toBe('~/Paint.app');
    expect(await keys('{PageDown}')).toBe('~/part 10.csv');
    expect(document.querySelectorAll('.ft-row[tabindex="0"]')).toHaveLength(1);
  });
});

describe('the menus', () => {
  it('of a file and of a folder; nothing there writes to the disk', async () => {
    const { user } = open(FILES());
    await menuOf(user, 'Notes.txt');
    expect(labels()).toEqual(['Open', 'Open in new tab', 'Reveal in Finder', 'Copy path', 'Copy name']);
    await user.keyboard('{Escape}');
    await menuOf(user, 'Work');
    expect(labels()).toEqual(['Open', 'Show only this folder', 'New session here', 'Reveal in Finder', 'Copy path', 'Copy name', 'Pin folder']);
    expect(labels().join()).not.toMatch(/rename|move|delete|trash/i);
  });

  it('copy the path and the name, and reveal in Finder', async () => {
    const { user } = open(FILES());
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    for (const what of ['Copy path', 'Copy name', 'Reveal in Finder']) {
      await menuOf(user, 'part 2.csv');
      await user.click(screen.getByRole('menuitem', { name: what }));
    }
    expect(writeText.mock.calls).toEqual([[`${HOME}/part 2.csv`], ['part 2.csv']]);
    await waitFor(() => expect(others).toHaveLength(1));
  });

  it('pin a folder, which the row on top then offers; New session here says which folder', async () => {
    const { user } = open(FILES());
    await menuOf(user, 'empty');
    await user.click(screen.getByRole('menuitem', { name: 'Pin folder' }));
    await user.click(screen.getByTestId('s8-folder-switch'));
    await user.click(screen.getByTestId(`s8-place-pin-${HOME}/empty`));
    await waitFor(() => expect(filesTree.get().root).toBe(`${HOME}/empty`));
    expect(await screen.findByTestId('files-note-empty')).toBeInTheDocument();
    await user.click(screen.getByTestId('s8-folder-home'));
    await menuOf(user, 'empty');
    expect(screen.getByRole('menuitem', { name: 'Unpin folder' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'New session here' }));
    expect(onNewSession).toHaveBeenCalledWith(`${HOME}/empty`);
  });
});

describe('the row on top', () => {
  it('goes to a part of the path, to a workspace, home, and to a typed folder; those are the recent ones', async () => {
    const { user } = open(FILES());
    await row('Work');
    await user.click(screen.getByTestId('s8-folder-switch'));
    const places = () => within(screen.getByTestId('s8-switcher')).getAllByRole('menuitemradio').map(item => [item.querySelector('.ui-menu-label')!.textContent, item.getAttribute('aria-checked')]);
    expect(places()).toEqual([['Home', 'true'], ['shop', 'false']]);
    await user.click(screen.getByTestId('s8-place-ws-shop'));
    await row('README.md');
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent('~/Work/shop');
    await user.click(screen.getByTestId('s8-crumb-1'));
    await row('Zoo');
    await user.click(screen.getByTestId('s8-folder-home'));
    await row('empty');
    fireEvent.keyDown(screen.getByTestId('files-tree'), { key: 'g', metaKey: true, shiftKey: true });
    await user.type(await screen.findByTestId('s8-goto-input'), 'Documents{Enter}');
    await row('plan.md');
    expect(recentFolders()).toEqual([`${HOME}/Documents`, `${HOME}/Work`, `${HOME}/Work/shop`]);
  });
});

describe('a folder outside home', () => {
  it('starts with the disk, whose name is the stroke itself', async () => {
    open(FILES());
    await row('Work');
    act(() => filesTree.setRoot('/tmp'));
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent(/^\/tmp$/);
    act(() => filesTree.setRoot('/tmp/notes'));
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent(/^\/tmp\/notes$/);
    act(() => filesTree.setRoot('/'));
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent(/^\/$/);
  });
});

describe('the file in front', () => {
  it('is shown in the tree when it changes, not again after a restart, and not when that is off', async () => {
    const file = `${HOME}/Work/shop/src/cart.ts`;
    const first = open(FILES(), { reveal: true });
    await row('Work');
    first.put({ front: file });
    expect(await row('cart.ts')).toHaveAttribute('aria-selected', 'true');
    await first.user.click(await row('Work'));
    quit(first);
    open(null, { reveal: true }, file);
    await row('Work');
    expect(await row('Work')).toHaveAttribute('aria-expanded', 'false');
  });

  it('off: the menu still does it, and offers the folder of a file that is elsewhere', async () => {
    const { user, put } = open(FILES());
    await row('Work');
    await user.click(screen.getByTestId('files-menu'));
    expect(screen.getByRole('menuitem', { name: 'Reveal the active file' })).toBeDisabled();
    await user.keyboard('{Escape}');
    put({ front: `${HOME}/Work/shop/README.md` });
    expect(filesTree.get().open.size).toBe(0);
    await user.click(screen.getByTestId('files-menu'));
    await user.click(screen.getByRole('menuitem', { name: 'Reveal the active file' }));
    expect(await row('README.md')).toHaveAttribute('aria-selected', 'true');

    act(() => filesTree.setRoot(`${HOME}/empty`));
    act(() => showInFiles(`${HOME}/Work/shop/README.md`, key => EN[key as keyof typeof EN]));
    expect(toasts()).toEqual(['README.md is not in ~/empty.']);
    act(() => getSnapshot().toasts[0]!.action!.run());
    expect(await row('README.md')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('s8-crumbs')).toHaveTextContent('~/Work/shop');
  });

  it('a tab’s menu shows a file, also when Files hasn’t been open yet', async () => {
    setDisk(fakeLocalFiles(FILES(), HOME));
    act(() => showInFiles(`${HOME}/Work/shop/README.md`, key => EN[key as keyof typeof EN]));
    open(null);
    expect(await row('README.md')).toHaveAttribute('aria-selected', 'true');
    expect(toasts()).toEqual([]);
  });
});

describe('what it can’t read', () => {
  it('a folder macOS keeps closed says so in its place, with the way to the setting', async () => {
    const openPrivacySettings = vi.fn(async () => true);
    (window as { gianDesktop?: unknown }).gianDesktop = { files: { openPrivacySettings } };
    const { user } = open({ ...FILES(), Documents: { denied: true } });
    await user.click(await row('Documents'));
    expect(await screen.findByTestId('files-note-error')).toHaveTextContent('macOS doesn’t let Gian read this folder.');
    await user.click(screen.getByTestId('files-privacy'));
    expect(openPrivacySettings).toHaveBeenCalledTimes(1);
    // The rows below it stay in their places.
    const top = (name: string) => screen.getByRole('treeitem', { name }).style.top;
    expect([top('Documents'), screen.getByTestId('files-note-error').style.top, top('empty')]).toEqual(['0px', '28px', '84px']);
    // Allowed since then: opening it again reads it.
    disk.files.Documents = { 'plan.md': '' };
    await user.click(await row('Documents'));
    await user.click(await row('Documents'));
    await row('plan.md');
  });

  it('the folder on top: denied, or gone, with a way out', async () => {
    const { user } = open({ ...FILES(), Documents: { denied: true } });
    await row('Work');
    act(() => filesTree.setRoot(`${HOME}/Documents`));
    expect(await screen.findByTestId('files-failed')).toHaveTextContent('You can allow it in System Settings › Privacy & Security › Files and Folders.');
    expect(screen.queryByTestId('files-privacy')).toBeNull();
    act(() => filesTree.setRoot(`${HOME}/nowhere`));
    await waitFor(() => expect(screen.getByTestId('files-failed')).toHaveTextContent('This folder is no longer there.'));
    await user.click(screen.getByRole('button', { name: 'Go to the home folder' }));
    await row('Work');
  });

  it.each([['old', 'Listing folders outside your Gian Workspaces needs a newer Gian Host.'], ['browser', 'The folders of this Mac are only shown in the Gian desktop app.']] as const)(
    'a Host or a window without local folders says so, and shows the workspaces (%s)', async (mode, words) => {
      setDisk(fakeLocalFiles(FILES(), HOME));
      disk.mode = mode;
      const { user } = open();
      expect(await screen.findByTestId('files-failed')).toHaveTextContent(words);
      await user.click(within(screen.getByTestId('files-failed')).getByRole('button', { name: 'Switch folder' }));
      await user.click(screen.getByTestId('s8-place-ws-shop'));
      await row('README.md');
      expect(rows()).toEqual(['src', 'README.md']);
      await user.click(await row('README.md'));
      expect(onOpenFile).toHaveBeenLastCalledWith(`${tree.path}/README.md`, expect.anything());
    });
});
