import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { FileEditorTab } from '../src/editor/FileEditorTab.js';
import { selectQuickOpenApps } from '../src/components/open-with-menu.js';
import { PreviewActions } from '../src/editor/PreviewActions.js';
import { AttachmentPreviewView } from '../src/panels8/preview-routing.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { mockFetch } from './setup.js';
import { chosenItem } from './ui.js';
import { renderWithOperations } from './operation-test-utils.js';

vi.mock('../src/editor/CodeEditor.js', () => ({
  CodeEditor: ({ value, path }: { value: string; path: string }) => (
    <textarea data-testid="code-editor" aria-label={path} defaultValue={value} />
  ),
}));

describe('File Preview Open in overhaul', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetFeedback();
  });

  it('selectQuickOpenApps prioritizes installed dev/preview apps and deduplicates configured editors', () => {
    const picked = selectQuickOpenApps(
      ['Safari', 'Cursor', 'Visual Studio Code', 'Antigravity', 'RandomUnlistedApp', 'TextEdit'],
      [{ id: 'e1', name: 'Visual Studio Code' }],
    );
    expect(picked).toEqual(['Cursor', 'Antigravity', 'TextEdit']);
  });

  it('opens the Open-in menu outside the clipping container and routes all target kinds', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    mockFetch(async (input, init) => {
      const url = String(input);
      if (url.includes('/file?path=')) {
        return new Response(JSON.stringify({ path: 'docs/my file café.ts', size: 12, content: 'export {};\n' }));
      }
      if (url.includes('/open')) {
        requests.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true }));
      }
      return new Response('{}', { status: 404 });
    });

    const onConfigureEditors = vi.fn();
    const { container } = renderWithOperations(
      <LocaleProvider locale="en">
        <div className="p8-body" style={{ overflow: 'hidden' }}>
          <FileEditorTab
            tabId="preview:file:1"
            workingTreeId="ws:demo"
            path="docs/my file café.ts"
            externalEditors={[{ id: 'ed-vsc', name: 'Visual Studio Code' }]}
            installedApps={['Visual Studio Code', 'Cursor', 'Antigravity', 'Xcode']}
            onConfigureEditors={onConfigureEditors}
          />
        </div>
      </LocaleProvider>,
    );

    await screen.findByTestId('code-editor');

    // Actions render even when rootPath is omitted.
    const caret = screen.getByRole('button', { name: 'Open with…' });
    fireEvent.click(caret);

    // The menu is in document.body, not inside the overflow:hidden container.
    expect(container.contains(screen.getByRole('menu'))).toBe(false);

    // Verify all expected menu entries are present.
    expect(screen.getByRole('menuitem', { name: 'Open in default app' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Reveal in Finder' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Open in Terminal' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Visual Studio Code' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Cursor' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Antigravity' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Xcode' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Configure apps…' })).toBeInTheDocument();

    // 1. Default app
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in default app' }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toEqual({
      url: '/api/working_trees/ws%3Ademo/open',
      body: { path: 'docs/my file café.ts', builtin: 'default' },
    });

    // 2. Configured editor
    fireEvent.click(caret);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Visual Studio Code' }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.body).toEqual({ path: 'docs/my file café.ts', editor_id: 'ed-vsc' });

    // 3. Installed app
    fireEvent.click(caret);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cursor' }));
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]?.body).toEqual({ path: 'docs/my file café.ts', app: 'Cursor' });

    // 4. Terminal
    fireEvent.click(caret);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Terminal' }));
    await waitFor(() => expect(requests).toHaveLength(4));
    expect(requests[3]?.body).toEqual({ path: 'docs/my file café.ts', builtin: 'terminal' });

    // 5. Configure apps…
    fireEvent.click(caret);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Configure apps…' }));
    expect(onConfigureEditors).toHaveBeenCalledTimes(1);
  });

  it('supports keyboard navigation (ArrowDown, ArrowUp, Home, End, Escape) and outside pointerdown dismissal', () => {
    const onOpenWith = vi.fn();
    render(
      <LocaleProvider locale="en">
        <PreviewActions
          path="/work/app.ts"
          onOpenWith={onOpenWith}
          externalEditors={[{ id: 'ed1', name: 'Cursor' }]}
        />
      </LocaleProvider>,
    );

    const caret = screen.getByRole('button', { name: 'Open with…' });
    caret.focus();
    fireEvent.click(caret, { detail: 1 });

    const menu = screen.getByRole('menu', { name: 'Open with…' });
    const items = screen.getAllByRole('menuitem');
    expect(items.length).toBeGreaterThanOrEqual(4);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(chosenItem()).toBe(items[0]);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(chosenItem()).toBe(items[1]);

    fireEvent.keyDown(menu, { key: 'End' });
    expect(chosenItem()).toBe(items[items.length - 1]);

    fireEvent.keyDown(menu, { key: 'Home' });
    expect(chosenItem()).toBe(items[0]);

    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(chosenItem()).toBe(items[items.length - 1]);

    // Escape closes menu and returns focus to trigger button.
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(caret);

    // Outside pointerdown closes menu.
    fireEvent.click(caret);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('Copy path, refused by the clipboard: the path stays on the page until somebody closes it (v0.8.5)', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true });
    render(<LocaleProvider locale="en"><PreviewActions path="/work/app.ts" /></LocaleProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    await waitFor(() => expect(getSnapshot().toasts).toMatchObject([{ kind: 'error', message: '/work/app.ts' }]));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
    expect(getSnapshot().toasts).toHaveLength(1);
  });

  it('surfaces a visible error toast when the open endpoint fails, even with an empty JSON body', async () => {
    mockFetch(async (input) => {
      const url = String(input);
      if (url.includes('/file?path=')) {
        return new Response(JSON.stringify({ path: 'a.ts', size: 1, content: 'x' }));
      }
      if (url.includes('/open')) {
        return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    renderWithOperations(
      <LocaleProvider locale="en">
        <FileEditorTab tabId="preview:err" workingTreeId="ws:demo" rootPath="/work" path="a.ts" />
      </LocaleProvider>,
    );

    await screen.findByTestId('code-editor');
    fireEvent.click(screen.getByRole('button', { name: 'Open with…' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in default app' }));

    await waitFor(() => {
      const toasts = getSnapshot().toasts;
      expect(toasts.some(t => t.kind === 'error' && /HTTP 500/.test(t.message))).toBe(true);
    });
  });

  it('AttachmentPreviewView shows Open in browser and Download for HTTP/relative URLs and hides unsupported local actions', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(
        <LocaleProvider locale="en">
          <AttachmentPreviewView name="diagram.png" url="/api/sessions/s1/attachments/diagram.png" />
        </LocaleProvider>,
      );

      expect(screen.queryByRole('button', { name: 'Open with…' })).toBeNull();
      expect(screen.queryByText('Reveal in Finder')).toBeNull();

      const openBrowser = screen.getByRole('button', { name: 'Open in browser' });
      fireEvent.click(openBrowser);
      expect(openSpy).toHaveBeenCalledWith('/api/sessions/s1/attachments/diagram.png', '_blank', 'noopener,noreferrer');

      expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    } finally {
      openSpy.mockRestore();
    }
  });
});
