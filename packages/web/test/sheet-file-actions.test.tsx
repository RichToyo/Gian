import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { SheetDocument } from '../src/components/Sheet.js';
import type { SheetTab, SheetOpenWith } from '../src/components/Sheet.js';
import { TerminalTab } from '../src/components/TerminalTab.js';

const fileTab: SheetTab = {
  id: 't1', group: 'files', name: 'foo.ts', kind: 'file', icoKind: 'ts', ico: 'TS',
  lines: [['1', 'const a = 1'], ['2', 'const b = 2']],
  fullPath: '/tmp/demo/src/foo.ts', viewMode: 'source',
};

const actions = {
  activateTab: vi.fn(), closeTab: vi.fn(), pinTab: vi.fn(), setTabViewMode: vi.fn(),
};

function renderSheet(props: Partial<React.ComponentProps<typeof SheetDocument>> = {}) {
  return render(<SheetDocument tab={fileTab} actions={actions} {...props} />);
}

describe('The row over a file in Preview', () => {
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    try { localStorage.clear(); } catch { /* ignore */ }
    writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  it('"More actions" menu offers copy contents and word-wrap toggle; the path has a button of its own', () => {
    renderSheet();
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByText('Copy file contents')).toBeTruthy();
    // Wrap is the default, so the toggle offers to disable it.
    expect(screen.getByText('Disable word wrap')).toBeTruthy();
  });

  it('Copy path writes the absolute fullPath to the clipboard', () => {
    renderSheet();
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    expect(writeText).toHaveBeenCalledWith('/tmp/demo/src/foo.ts');
  });

  it('a terminal’s row has its folder and copies it; a folder has nothing for Quick Look (v0.8.5)', () => {
    Object.assign(window, { gianDesktop: { platform: 'darwin', quickLook: vi.fn() } });
    try {
      render(<TerminalTab profile={{ cwd: '/work/demo/' }}><p>output</p></TerminalTab>);
      expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Copy path']);
      fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
      expect(writeText).toHaveBeenCalledWith('/work/demo');
    } finally {
      Reflect.deleteProperty(window, 'gianDesktop');
    }
  });

  it('Copy file contents writes the joined line text', () => {
    renderSheet();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByText('Copy file contents'));
    expect(writeText).toHaveBeenCalledWith('const a = 1\nconst b = 2');
  });

  it('toggling word wrap lets the code scroll sideways, and is kept', () => {
    const { container } = renderSheet();
    const content = () => container.querySelector('.doc-body')!;
    expect(content().className).not.toContain('nowrap');
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByText('Disable word wrap'));
    expect(content().className).toContain('nowrap');
    expect(localStorage.getItem('gian.sheet.wordwrap')).toBe('off');
  });

  it('shows the path in the row of tools, the folder apart from the name', () => {
    const { container } = renderSheet();
    expect(container.querySelector('.tool-row .file-dir')?.textContent).toBe('/tmp/demo/src/');
    expect(container.querySelector('.tool-row .file-name')?.textContent).toBe('foo.ts');
  });

  it('"Open with…" menu lists the default app, Finder, Terminal and configured apps; routes correctly', () => {
    const onOpenWith = vi.fn<(tab: SheetTab, target: SheetOpenWith) => void>();
    renderSheet({
      onOpenWith,
      externalEditors: [{ id: 'vsc', name: 'VS Code' }],
      onConfigureEditors: () => {},
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open with…' }));
    // System actions kept in the menu…
    expect(screen.getByText('Reveal in Finder')).toBeTruthy();
    expect(screen.getByText('Open in Terminal')).toBeTruthy();
    // …with the default app before them, as for a file of a session.
    expect(screen.getByText('Open in default app')).toBeTruthy();
    // Configured app + the Settings link.
    expect(screen.getByText('VS Code')).toBeTruthy();
    expect(screen.getByText(/configure apps/i)).toBeTruthy();

    fireEvent.click(screen.getByText('VS Code'));
    expect(onOpenWith).toHaveBeenCalledWith(fileTab, { kind: 'editor', id: 'vsc' });

    fireEvent.click(screen.getByRole('button', { name: 'Open with…' }));
    fireEvent.click(screen.getByText('Reveal in Finder'));
    expect(onOpenWith).toHaveBeenCalledWith(fileTab, { kind: 'system', name: 'finder' });
  });

  it('hides the "Open with…" control when no onOpenWith is provided', () => {
    renderSheet();
    expect(screen.queryByRole('button', { name: 'Open with…' })).toBeNull();
  });

  function openTab(name: string, id: string) {
    cleanup(); // unmount any previous render so there's a single Open button
    const onOpenWith = vi.fn<(tab: SheetTab, target: SheetOpenWith) => void>();
    const tab: SheetTab = { ...fileTab, id, name, fullPath: `/tmp/demo/${name}` };
    render(<SheetDocument tab={tab} actions={actions} onOpenWith={onOpenWith} onConfigureEditors={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /^Open$/ }));
    return { onOpenWith, tab };
  }

  // Built-in category defaults (no openApps configured): code → TextEdit;
  // web/images/pdf → new tab (system 'browser'); other → reveal in Finder.
  it('smart Open: a text/code file defaults to TextEdit', () => {
    const { onOpenWith, tab } = openTab('util.ts', 'c1');
    expect(onOpenWith).toHaveBeenCalledWith(tab, { kind: 'app', app: 'TextEdit' });
  });

  it('smart Open: pdf/images use a new tab while HTML defaults to Browser', () => {
    expect(openTab('doc.pdf', 'p1').onOpenWith).toHaveBeenCalledWith(expect.any(Object), { kind: 'system', name: 'browser' });
    expect(openTab('pic.png', 'i1').onOpenWith).toHaveBeenCalledWith(expect.any(Object), { kind: 'system', name: 'browser' });
    expect(openTab('page.html', 'w1').onOpenWith).toHaveBeenCalledWith(expect.any(Object), { kind: 'system', name: 'gian-browser' });
  });

  it('smart Open: an unknown/binary file reveals in Finder', () => {
    const { onOpenWith, tab } = openTab('archive.zip', 'z1');
    expect(onOpenWith).toHaveBeenCalledWith(tab, { kind: 'system', name: 'finder' });
  });

  it('smart Open: honours a per-category app override (Settings)', () => {
    const onOpenWith = vi.fn<(tab: SheetTab, target: SheetOpenWith) => void>();
    const tab: SheetTab = { ...fileTab, id: 'o1', name: 'util.ts', fullPath: '/tmp/demo/util.ts' };
    render(<SheetDocument tab={tab} actions={actions} onOpenWith={onOpenWith} openApps={{ code: 'Visual Studio Code' }} onConfigureEditors={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /^Open$/ }));
    expect(onOpenWith).toHaveBeenCalledWith(tab, { kind: 'app', app: 'Visual Studio Code' });
  });

  it('an image tab renders the file via <img> from /raw (not as text)', () => {
    const imgTab: SheetTab = {
      id: 'i1', group: 'files', name: 'logo.png', kind: 'file', icoKind: 'img', ico: '',
      previewKind: 'image', rawSrc: '/api/working_trees/ws%3Ademo/raw?path=logo.png',
      fullPath: '/tmp/demo/logo.png',
    };
    const { container } = render(<SheetDocument tab={imgTab} actions={actions} />);
    const img = container.querySelector('.doc-picture img') as HTMLImageElement | null;
    expect(img).toBeTruthy();
    expect(img!.getAttribute('src')).toContain('/raw?path=logo.png');
  });

  it('the "Open with…" menu shows app icons for Finder/Terminal + configured apps', () => {
    const onOpenWith = vi.fn<(tab: SheetTab, target: SheetOpenWith) => void>();
    render(
      <SheetDocument tab={fileTab} actions={actions} onOpenWith={onOpenWith} externalEditors={[{ id: 'vsc', name: 'VS Code' }]} onConfigureEditors={() => {}} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open with…' }));
    const icons = Array.from(document.querySelectorAll('[role="menu"] .app-icon')) as HTMLImageElement[];
    // Finder, Terminal, VS Code each get an <img> icon (404 → fallback handled at runtime).
    const srcs = icons.map(i => i.getAttribute('src') ?? '');
    expect(srcs.some(s => s.includes('name=Finder'))).toBe(true);
    expect(srcs.some(s => s.includes('name=Terminal'))).toBe(true);
    expect(srcs.some(s => s.includes('name=VS%20Code'))).toBe(true);
  });

  it('where the Host has no icon of an app there is a sign, never an empty square (v0.8.5)', () => {
    const editors = { externalEditors: [{ id: 'vsc', name: 'VS Code' }], onOpenWith: () => {}, onConfigureEditors: () => {} };
    const row = (code: string) => <SheetDocument tab={fileTab} actions={actions} openApps={{ code }} {...editors} />;
    const { rerender } = render(row('VS Code'));
    const open = screen.getByRole('button', { name: /^Open$/ });
    fireEvent.error(open.querySelector('img.app-icon')!);
    expect(open.querySelector('img')).toBeNull();
    expect(open.querySelector('.ui-btn-icon svg.app-icon.lucide-external-link')).toBeInTheDocument();
    // Another app has its own again.
    rerender(row('Zed'));
    expect(open.querySelector('img.app-icon')?.getAttribute('src')).toContain('name=Zed');

    // Too narrow for its word: that sign, not the icon, which may be as pale as the page.
    const css = readFileSync('src/styles/documents.css', 'utf8');
    const under = (selector: string, width: string) => Number(css.match(new RegExp(`@container tools \\(${width} ([\\d.]+)px\\) \\{ ${selector.replace(/\./g, '\\.')} \\{ display: none; \\} \\}`))?.[1]);
    expect(open.querySelectorAll('.tool-sign')).toHaveLength(1);
    expect([under('.tool-label', 'max-width:'), under('.tool-open .app-icon', 'max-width:'), under('.tool-open .tool-sign', 'width >')]).toEqual([360, 360, 360]);

    fireEvent.click(screen.getByRole('button', { name: 'Open with…' }));
    const app = screen.getByRole('menuitem', { name: 'VS Code' });
    fireEvent.error(app.querySelector('img.app-icon')!);
    expect(app.querySelector('img')).toBeNull();
    expect(app.querySelector('svg.lucide-external-link')).toBeInTheDocument();
  });
});
