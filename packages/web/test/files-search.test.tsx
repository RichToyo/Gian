/**
 * Finding files by name in the rail's Files (v0.8.4): what is asked for and
 * when, how the answers are shown, and that Desktop, Documents and Downloads
 * wait until somebody opens them or asks for them.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeLocalFiles, type FakeFolder } from '../harness/local-files.js';
import { filesTree } from '../src/files/files-tree.js';
import { HOME, disk, labels, onNewSession, onOpenFile, open, others, resetFiles, row, rows, setDisk } from './files-on-disk.js';
import { compose, finish, imeKey } from './input-method.js';

const FILES = (): FakeFolder => ({
  Work: { shop: { src: { 'cart.ts': '', 'shopCartRow.tsx': '', deep: { 'my cart.md': '' } }, node_modules: { 'cart.js': '' } }, 'recart.txt': '' },
  Documents: { 'cart plan.md': '' }, Desktop: { 'cart.png': '' }, Downloads: {},
  Cart: {}, '.cart': '',
});
const field = () => screen.getByTestId<HTMLInputElement>('files-search');
const type = (words: string) => fireEvent.change(field(), { target: { value: words } });
const hits = () => [...document.querySelectorAll<HTMLElement>('.ft-hit')].map(hit => `${hit.querySelector('.ft-name')!.textContent} | ${hit.querySelector('.ft-in')!.textContent}`);
const searches = () => disk.asked.filter(item => item.startsWith('search ')).map(item => item.slice(7).replace(HOME, '~'));
const found = async (count: number) => { await waitFor(() => { expect(hits()).toHaveLength(count); expect(screen.getByTestId('files-found')).toHaveAttribute('aria-busy', 'false'); }); };

beforeEach(resetFiles);

describe('finding a file by name', () => {
  it('shows name and folder, best first: the name, its start, a word in it, its first letters, a part', async () => {
    open(FILES());
    await row('Work');
    type('cart');
    await found(5);
    expect(hits()).toEqual(['Cart | ~', 'cart.ts | ~/Work/shop/src', 'my cart.md | ~/Work/shop/src/deep', 'recart.txt | ~/Work', 'shopCartRow.tsx | ~/Work/shop/src']);
    expect(document.querySelector('.ft-hit mark')).toHaveTextContent('Cart');
    expect(screen.getByRole('status')).toHaveTextContent('5 found');
    type('scr');
    await found(1);
    expect(hits()).toEqual(['shopCartRow.tsx | ~/Work/shop/src']);
  });

  it('asks once for a word typed quickly, and a new letter stops the search that runs', async () => {
    open(FILES());
    await row('Work');
    const stopped: string[] = [];
    disk.delay = route => (route === 'search' ? 60 : 0);
    const respond = disk.respond;
    disk.respond = (url, signal) => { if (url.includes('/search?')) signal!.addEventListener('abort', () => stopped.push(new URL(url, 'http://gian.test').searchParams.get('q')!)); return respond(url, signal); };
    for (const words of ['c', 'ca', 'car']) type(words);
    await waitFor(() => expect(searches()).toEqual(['~ car']));
    expect(stopped).toEqual([]);
    type('cart');
    expect(stopped).toEqual(['car']);
    await found(5);
    expect(searches()).toEqual(['~ car', '~ cart']);
    // What was found stays on screen until the next answer is there.
    type('cart.ts');
    expect(hits()).toHaveLength(5);
    await found(1);
  });

  it('waits for a short rest between two letters', async () => {
    open(FILES());
    await row('Work');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const words of ['c', 'ca', 'car']) { type(words); act(() => { vi.advanceTimersByTime(60); }); }
      expect(searches()).toEqual([]);
      act(() => { vi.advanceTimersByTime(40); });
      expect(searches()).toEqual(['~ car']);
    } finally { vi.useRealTimers(); }
  });

  it('a word of an input method is one search, and its keys walk and close nothing', async () => {
    const { user } = open(FILES());
    await user.click(await row('Work'));
    await user.keyboard('{Meta>}f{/Meta}');
    compose(field(), ['c', 'ca', 'car']);
    for (const key of ['ArrowDown', 'Enter', 'Escape']) imeKey(field(), key);
    await act(() => new Promise(done => setTimeout(done, 200)));
    expect([searches(), onOpenFile.mock.calls.length, field().value]).toEqual([[], 0, 'car']);
    finish(field(), 'cart', 'Enter', 'safari');
    await found(5);
    expect([searches(), onOpenFile.mock.calls.length]).toEqual([['~ cart'], 0]);
  });

  it('⌘F goes to the field, the arrows walk, Enter opens, Escape brings the tree back', async () => {
    const { user } = open(FILES());
    await user.click(await row('Work'));
    await user.keyboard('{Meta>}f{/Meta}');
    expect(field()).toHaveFocus();
    const before = field();
    await user.keyboard('cart');
    await found(5);
    const active = () => document.getElementById(field().getAttribute('aria-activedescendant')!)!.dataset.path!.replace(HOME, '~');
    expect(active()).toBe('~/Cart');
    await user.keyboard('{ArrowDown}');
    expect(active()).toBe('~/Work/shop/src/cart.ts');
    await user.keyboard('{Enter}');
    expect(onOpenFile.mock.calls.map(call => call[0])).toEqual([`${HOME}/Work/shop/src/cart.ts`]);
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(active()).toBe('~/Work/shop/src/shopCartRow.tsx');
    await user.keyboard('{Escape}');
    expect([field().value, hits(), field() === before, document.activeElement === before]).toEqual(['', [], true, true]);
    expect(rows()).toContain('  shop');
    // With nothing to clear, Escape leaves the field for the tree.
    await user.keyboard('{Escape}');
    expect(document.activeElement).toHaveClass('ft-row');
  });

  it('⌘F is not for Files while something else has the focus', async () => {
    const { user } = open(FILES());
    await row('Work');
    const other = document.body.appendChild(document.createElement('textarea'));
    other.focus();
    await user.keyboard('{Meta>}f{/Meta}');
    expect(other).toHaveFocus();
    other.remove();
    await user.keyboard('{Meta>}f{/Meta}');
    expect(field()).toHaveFocus();
  });

  it('a click opens, and so does a double click; a folder and “Show in folder” go to the tree', async () => {
    const { user } = open(FILES());
    await row('Work');
    type('cart');
    await found(5);
    const hit = (name: string) => screen.getAllByRole('option').find(item => item.querySelector('.ft-name')!.textContent === name)!;
    await user.dblClick(hit('recart.txt'));
    expect(onOpenFile.mock.calls.at(-1)).toEqual([`${HOME}/Work/recart.txt`, {}]);
    await user.pointer({ keys: '[MouseRight]', target: hit('my cart.md') });
    expect(labels()).toEqual(['Open', 'Open in new tab', 'Show in folder', 'Reveal in Finder', 'Copy path', 'Copy name']);
    await user.click(screen.getByRole('menuitem', { name: 'Show in folder' }));
    expect(await row('my cart.md')).toHaveAttribute('aria-selected', 'true');
    expect(field().value).toBe('');
    type('cart');
    await found(5);
    await user.pointer({ keys: '[MouseRight]', target: hit('Cart') });
    expect(labels()).toEqual(['Open', 'Show only this folder', 'New session here', 'Reveal in Finder', 'Copy path', 'Copy name', 'Pin folder']);
    await user.click(screen.getByRole('menuitem', { name: 'New session here' }));
    expect(onNewSession).toHaveBeenCalledWith(`${HOME}/Cart`);
    await user.click(hit('Cart'));
    expect(await row('Cart')).toHaveAttribute('aria-expanded', 'true');
  });

  it('looks in the folder on top, and in hidden and build folders only when set to', async () => {
    const { put } = open(FILES());
    await row('Work');
    act(() => filesTree.setRoot(`${HOME}/Work`));
    type('cart');
    await found(4);
    put({ ignored: true });
    await found(5);
    expect(hits()).toContain('cart.js | ~/Work/shop/node_modules');
    act(() => filesTree.setRoot(null));
    put({ hidden: true });
    await waitFor(() => expect(hits()).toContain('.cart | ~'));
    expect(searches().every(item => / cart$/.test(item))).toBe(true);
  });

  it('says so when nothing has that name', async () => {
    open(FILES());
    await row('Work');
    type('quarterly');
    expect(await screen.findByTestId('files-nothing')).toHaveTextContent('Nothing is called “quarterly”Gian looked at the names in your home folder and the folders in it.');
    type('   ');
    await row('Work');
  });

  it('sends a name with an accent in both spellings', async () => {
    open(FILES());
    await row('Work');
    const urls: string[] = [];
    const respond = disk.respond;
    disk.respond = (url, signal) => { urls.push(url); return respond(url, signal); };
    type('re\u0301sume\u0301');
    await waitFor(() => expect(urls).toHaveLength(1));
    const query = new URL(urls[0]!, 'http://gian.test').searchParams;
    expect([query.get('q'), query.get('nfd')]).toEqual(['r\u00e9sum\u00e9', 're\u0301sume\u0301']);
  });
});

describe('Documents, Desktop and Downloads', () => {
  it('are not searched until somebody asks for it; their files then come in at their place', async () => {
    const { user } = open(FILES());
    await row('Work');
    type('cart');
    await found(5);
    expect(searches()).toEqual(['~ cart']);
    expect(screen.getByTestId('files-offer')).toHaveTextContent('Also search Documents, Desktop and Downloads');
    await user.click(screen.getByTestId('files-offer'));
    await found(7);
    expect(searches().slice(1).sort()).toEqual(['~ cart', '~/Desktop cart', '~/Documents cart', '~/Downloads cart']);
    expect(hits().slice(0, 4)).toEqual(['Cart | ~', 'cart.png | ~/Desktop', 'cart.ts | ~/Work/shop/src', 'cart plan.md | ~/Documents']);
    expect(screen.queryByTestId('files-offer')).toBeNull();
    expect(field()).toHaveFocus();
  });

  it('one that was opened in Files is searched from then on, also after a restart', async () => {
    const first = open(FILES());
    await first.user.click(await row('Documents'));
    await row('cart plan.md');
    type('cart');
    await found(6);
    expect(screen.getByTestId('files-offer')).toHaveTextContent('Also search Desktop and Downloads');
    // Closed again, so that the restart does not open it once more.
    type('');
    await first.user.click(await row('Documents'));
    first.unmount();
    filesTree.saveNow();
    filesTree.resetForTests();
    open();
    await row('Work');
    type('cart');
    await found(6);
    // Elsewhere there is nothing to leave out.
    act(() => filesTree.setRoot(`${HOME}/Work`));
    await found(4);
    expect(screen.queryByTestId('files-offer')).toBeNull();
  });

  it('one that macOS keeps closed is named, and the other results are there', async () => {
    const { user } = open({ ...FILES(), Desktop: { denied: true } });
    await row('Work');
    type('cart');
    await found(5);
    await user.click(screen.getByTestId('files-offer'));
    await found(6);
    expect(screen.getByTestId('files-denied')).toHaveTextContent('macOS doesn’t let Gian read Desktop.');
  });

  it('the folder on top being closed is not the same as nothing found', async () => {
    open({ ...FILES(), Desktop: { denied: true } });
    await row('Work');
    act(() => filesTree.setRoot(`${HOME}/Desktop`));
    type('cart');
    expect(await screen.findByTestId('files-failed')).toHaveTextContent('macOS doesn’t let Gian read this folder.');
    expect(screen.queryByTestId('files-nothing')).toBeNull();
    expect(screen.queryByTestId('files-denied')).toBeNull();
  });

  it('a slow one holds nothing back', async () => {
    const { user } = open(FILES());
    await row('Work');
    disk.delay = (route, path) => (route === 'search' && path.endsWith('Documents') ? 400 : 0);
    type('cart');
    await found(5);
    await user.click(screen.getByTestId('files-offer'));
    await waitFor(() => expect(hits()).toHaveLength(6));
    expect(screen.getByTestId('files-found')).toHaveAttribute('aria-busy', 'true');
    await found(7);
  });
});

describe('when a search ends early or fails', () => {
  it('shows the best 200 and says that there are more', async () => {
    open({ many: Object.fromEntries(Array.from({ length: 230 }, (_, index) => [`cart ${index}.md`, ''])), ...FILES() });
    await row('many');
    type('cart');
    await found(200);
    expect(screen.getByTestId('files-limit-results')).toHaveTextContent('These are the best 200. More letters find the rest.');
    expect(screen.queryByTestId('files-limit-cut')).toBeNull();
  });

  it('says when it did not look everywhere', async () => {
    setDisk(fakeLocalFiles(FILES(), HOME));
    const respond = disk.respond;
    disk.respond = (url, signal) => { const answer = respond(url, signal); return url.includes('/search?') ? answer!.then(({ status, body }) => ({ status, body: { ...body as object, limits: ['time'] } })) : answer; };
    open();
    await row('Work');
    type('cart');
    await found(5);
    expect(screen.getByTestId('files-limit-cut')).toHaveTextContent('There is more in your home folder than one search looks through.');
  });

  it('says why it failed', async () => {
    open(FILES());
    await row('Work');
    disk.respond = async url => (url.includes('/search?') ? { status: 404, body: { error: 'not_found' } } : { status: 200, body: {} });
    type('cart');
    expect(await screen.findByTestId('files-failed')).toHaveTextContent('This folder is no longer there.');
    expect(screen.queryByTestId('files-nothing')).toBeNull();
  });

  it('an older Host still finds the files of a workspace', async () => {
    setDisk(fakeLocalFiles(FILES(), HOME));
    disk.mode = 'old';
    const { user } = open();
    await user.click(within(await screen.findByTestId('files-failed')).getByRole('button', { name: 'Switch folder' }));
    await user.click(screen.getByTestId('s8-place-ws-shop'));
    await row('README.md');
    type('cart');
    await found(1);
    expect(hits()).toEqual(['cart.ts | ~/Work/shop/src']);
    expect(others.every(url => url.startsWith('/api/working_trees/'))).toBe(true);
  });
});
