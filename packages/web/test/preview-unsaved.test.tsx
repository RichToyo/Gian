/**
 * Preview keeps unsaved text: another Preview tab, another panel or no panel
 * in front doesn't lose it, and closing its tab asks first, as in the
 * window's tabs.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { textSha256 } from '../src/editor/FileEditorTab.js';
import { __resetPreviewForTests, getPreview, openPreview, updatePreview } from '../src/panels8/preview-model.js';
import { stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';

// Monaco does not run in jsdom: a textarea stands in for it.
vi.mock('../src/editor/CodeEditor.js', () => ({
  CodeEditor: ({ value, onChange, path }: { value: string; onChange: (text: string) => void; path: string }) => (
    <textarea aria-label={path} defaultValue={value} onChange={event => onChange(event.target.value)} />
  ),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const file = (path: string) => ({ kind: 'file' as const, workingTreeId: 'wt', path });
const tabId = (path: string) => `file:wt:${path}`;

let files: Record<string, string>;
let refuse: boolean;
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('gian.gettingStarted.hidden', '1');
  __resetPreviewForTests();
  files = { 'a.ts': 'one', 'b.ts': 'two' };
  refuse = false;
});
afterEach(() => __resetPreviewForTests());

async function boot() {
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  mockFetch(async (input, init) => {
    const url = String(input);
    const read = /\/api\/working_trees\/wt\/file(?:\?path=(.*))?$/.exec(url);
    if (read && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { path: string; content: string };
      if (refuse) return json({ error: 'file changed on disk' }, 409);
      files[body.path] = body.content;
      return json({ path: body.path, size: 1, sha256: await textSha256(body.content), mtime_ms: 1 });
    }
    if (read) { const path = decodeURIComponent(read[1] ?? ''); return json({ path, size: 1, content: files[path] }); }
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (['/api/tasks', '/api/working_trees', '/api/workspaces', '/api/sessions'].includes(url)) return json([]);
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => socket.fakeOpen());
  act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
  act(() => socket.fakeMessage(sync));
  act(() => updatePreview(state => openPreview(openPreview(state, file('b.ts'), { pin: true }), file('a.ts'))));
  fireEvent.click(await screen.findByTestId('topbar-mode-preview'));
  fireEvent.change(await editor('a.ts'), { target: { value: 'one, edited' } });
}
const editor = (path: string) => screen.findByRole<HTMLTextAreaElement>('textbox', { name: path });
const show = (path: string) => fireEvent.click(screen.getByTestId(`preview-tab-${tabId(path)}`));
const close = (path: string) => fireEvent.click(screen.getByTestId(`preview-close-${tabId(path)}`));
const open = () => getPreview().tabs.map(tab => tab.id);

describe('unsaved text in Preview', () => {
  it('is still there after another Preview tab, and the tab says that it isn’t saved', async () => {
    await boot();
    expect(within(screen.getByTestId(`preview-tab-${tabId('a.ts')}`)).getByRole('img', { name: 'Unsaved changes' })).toBeInTheDocument();
    expect(within(screen.getByTestId(`preview-tab-${tabId('b.ts')}`)).queryByRole('img', { name: 'Unsaved changes' })).toBeNull();
    show('b.ts');
    expect(await editor('b.ts')).toHaveValue('two');
    expect(screen.queryByRole('textbox', { name: 'a.ts' })).toBeNull();
    show('a.ts');
    expect(await editor('a.ts')).toHaveValue('one, edited');
    // Only unsaved pages stay behind the one in front.
    expect(document.querySelectorAll('[data-testid="panel2-preview"] textarea')).toHaveLength(1);
  });

  it('is still there after the panel was closed and opened again', async () => {
    await boot();
    fireEvent.click(screen.getByTestId('topbar-mode-preview'));
    // Hidden itself, not only with its panel: Browser or Terminal may be in front there.
    await waitFor(() => expect(screen.getByTestId('panel2-preview')).toHaveAttribute('hidden'));
    fireEvent.click(screen.getByTestId('topbar-mode-preview'));
    expect(await editor('a.ts')).toHaveValue('one, edited');
  });

  it('asks before its tab closes, also from behind: Cancel keeps it, Don’t save drops it', async () => {
    await boot();
    show('b.ts');
    close('a.ts');
    const ask = await screen.findByTestId('unsaved-dialog');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('a.ts');
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('unsaved-dialog')).toBeNull());
    expect(open()).toContain(tabId('a.ts'));
    show('a.ts');
    expect(await editor('a.ts')).toHaveValue('one, edited');
    close('a.ts');
    fireEvent.click(within(await screen.findByTestId('unsaved-dialog')).getByRole('button', { name: /^Don.t save/ }));
    await waitFor(() => expect(open()).toEqual([tabId('b.ts')]));
    expect(files['a.ts']).toBe('one');
  });

  it('is saved by Save before the tab closes, and the tab stays when that fails', async () => {
    await boot();
    refuse = true;
    close('a.ts');
    fireEvent.click(within(await screen.findByTestId('unsaved-dialog')).getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(screen.queryByTestId('unsaved-dialog')).toBeNull());
    expect(open()).toContain(tabId('a.ts'));
    expect(await editor('a.ts')).toHaveValue('one, edited');
    refuse = false;
    close('a.ts');
    fireEvent.click(within(await screen.findByTestId('unsaved-dialog')).getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(open()).toEqual([tabId('b.ts')]));
    expect(files['a.ts']).toBe('one, edited');
  });

  it('a tab without any closes at once, and a closed panel keeps no page', async () => {
    await boot();
    close('b.ts');
    await waitFor(() => expect(open()).toEqual([tabId('a.ts')]));
    expect(screen.queryByTestId('unsaved-dialog')).toBeNull();
    fireEvent.change(await editor('a.ts'), { target: { value: 'one' } });
    fireEvent.click(screen.getByTestId('topbar-mode-preview'));
    await waitFor(() => expect(screen.queryByTestId('panel2-preview')).toBeNull());
  });
});
