// One list for every sidebar (v0.8.5): ui/SideList.tsx draws its rows, heads
// and signs, styles/side-list.css has their sizes. What each page puts into it
// is tested with the page.
import { readdirSync, readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { Folder } from 'lucide-react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { MenuProvider, nextWaiting, SideAdd, sideList, SideNeeds, SideRow, SideSection } from '../src/ui/index.js';
import { PageSlotsContext } from '../src/workbench/page-slots.js';

const inApp = (node: ReactNode) => render(<LocaleProvider locale="en"><MenuProvider><div {...sideList()}>{node}</div></MenuProvider></LocaleProvider>);
const files = (end: RegExp) => readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => end.test(file)).sort();
const read = (file: string) => readFileSync(`src/${file}`, 'utf8');
const plain = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const rulesOf = (css: string) => [...plain(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body!.trim().replace(/\s+/g, ' ') }));

describe('a row', () => {
  it('is one button: its icon, its name, and at its end what it has to say', () => {
    const onClick = vi.fn();
    inApp(<SideRow icon={<Folder />} name="docs" end="2m" onClick={onClick} data-testid="row" />);
    const row = screen.getByTestId('row');
    expect(row.tagName).toBe('BUTTON');
    expect(row).toHaveAttribute('type', 'button');
    expect([...row.children].map(part => part.className)).toEqual(['side-ic', 'side-name', 'side-end']);
    fireEvent.click(row);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('says in its tooltip what it had on a second line, and its full name only when that is cut', () => {
    inApp(<><SideRow name="Lead" more="Claude Code · 2 Workers" data-testid="more" /><SideRow name="A long name" data-testid="cut" /><SideRow name="Lead" after="@ Mac mini" full="Lead @ Mac mini" data-testid="far" /></>);
    expect(screen.getByTestId('more')).toHaveAttribute('data-tip', 'Lead\nClaude Code · 2 Workers');
    expect(screen.getByTestId('more')).toHaveAttribute('aria-description', 'Claude Code · 2 Workers');
    expect(screen.getByTestId('cut')).toHaveAttribute('data-tip-cut', 'A long name');
    expect(screen.getByTestId('cut')).not.toHaveAttribute('data-tip');
    // Where the text behind the name is cut, both.
    expect(screen.getByTestId('far')).toHaveAttribute('data-tip-cut', 'Lead @ Mac mini');
    // Beside the sidebar, not over the next row.
    expect(screen.getByTestId('cut').closest('[data-tip-side]')).toHaveAttribute('data-tip-side', 'right');
  });

  it('marks the open one and those with news', () => {
    inApp(<><SideRow name="Open" current data-testid="open" /><SideRow name="New" unread data-testid="new" /><SideRow name="Read" data-testid="read" /></>);
    expect(screen.getByTestId('open')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('new')).toHaveAttribute('data-unread', 'true');
    for (const name of ['aria-current', 'data-unread', 'aria-expanded']) expect(screen.getByTestId('read')).not.toHaveAttribute(name);
  });

  it('opens what is under it from the caret or with the arrow keys, and only then is no button itself', () => {
    const onToggle = vi.fn(), onClick = vi.fn();
    const row = (open: boolean) => <SideRow name="Lead" fold={{ open, onToggle, label: 'Workers', testId: 'fold' }} onClick={onClick} data-testid="row" />;
    const { unmount } = inApp(row(false));
    expect(screen.getByTestId('row').tagName).toBe('DIV');
    expect(screen.getByTestId('row')).toHaveAttribute('role', 'button');
    fireEvent.click(screen.getByRole('button', { name: 'Workers' }));
    expect(onToggle).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'ArrowRight' });
    expect(onToggle).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'ArrowLeft' });
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(onClick).not.toHaveBeenCalled();
    for (const key of ['Enter', ' ']) fireEvent.keyDown(screen.getByTestId('row'), { key });
    expect(onClick).toHaveBeenCalledTimes(2);
    // Enter on the caret is the caret's.
    fireEvent.keyDown(screen.getByTestId('fold'), { key: 'Enter' });
    expect(onClick).toHaveBeenCalledTimes(2);
    unmount();
    inApp(row(true));
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'ArrowLeft' });
    expect(onToggle).toHaveBeenLastCalledWith(false);
  });

  it('without a caret of its own it is what opens, and says so', () => {
    inApp(<SideRow name="docs" fold={{ open: true }} data-testid="row" />);
    expect(screen.getByTestId('row').tagName).toBe('BUTTON');
    expect(screen.getByTestId('row')).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('a section', () => {
  const section = (props: Partial<Parameters<typeof SideSection>[0]> = {}) => (
    <SideSection id="s" label="Channels" icon={<Folder />} toggleTestId="s-toggle" onToggle={() => undefined} {...props}><SideRow name="build" /><SideAdd name="Add channels" /></SideSection>
  );

  it('is closed and opened by its head', () => {
    const onToggle = vi.fn();
    const { unmount } = inApp(section({ onToggle }));
    expect(screen.getByRole('region', { name: 'Channels' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('s-toggle'));
    expect(onToggle).toHaveBeenLastCalledWith(false);
    unmount();
    inApp(section({ onToggle, open: false }));
    expect(screen.getByTestId('s-toggle')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByTestId('s-toggle'));
    expect(onToggle).toHaveBeenLastCalledWith(true);
  });

  it('closed, it says how many rows it left out; that row opens it too', () => {
    const onToggle = vi.fn();
    const { unmount } = inApp(section({ onToggle, open: false, left: 3 }));
    fireEvent.click(screen.getByRole('button', { name: '3 more' }));
    expect(onToggle).toHaveBeenCalledWith(true);
    unmount();
    inApp(section({ open: true, left: 3 }));
    expect(screen.queryByRole('button', { name: '3 more' })).toBeNull();
  });

  it('that always shows its rows has no button and no caret', () => {
    inApp(<SideSection id="s" label="Built-in" icon={<Folder />}><SideRow name="Browser" /></SideSection>);
    expect(within(screen.getByRole('heading')).queryByRole('button')).toBeNull();
    expect(document.querySelector('.side-turn')).toBeNull();
  });
});

describe('what waits for the owner', () => {
  it('has one row, only while there is something', () => {
    const onGo = vi.fn();
    const { rerender } = render(<LocaleProvider locale="en"><SideNeeds n={0} onGo={onGo} /></LocaleProvider>);
    expect(screen.queryByTestId('side-needs')).toBeNull();
    rerender(<LocaleProvider locale="en"><SideNeeds n={2} onGo={onGo} /></LocaleProvider>);
    expect(screen.getByTestId('side-needs-count')).toHaveTextContent('2');
    expect(screen.getByTestId('side-needs-count')).toHaveAttribute('data-kind', 'needs');
    fireEvent.click(screen.getByTestId('side-needs'));
    expect(onGo).toHaveBeenCalledTimes(1);
  });

  it('leads to the first, then to the one after the open one, and round again', () => {
    const go = (open: string) => nextWaiting(['a', 'b', 'c'], item => item === open);
    expect([go('elsewhere'), go('a'), go('b'), go('c')]).toEqual(['a', 'b', 'c', 'a']);
    expect(nextWaiting([], () => false)).toBeUndefined();
  });
});

describe('one file for them', () => {
  const list = rulesOf(read('styles/side-list.css'));
  const says = (selector: string) => list.filter(rule => rule.selector === selector).map(rule => rule.body).join(' ');
  const sizes = Object.fromEntries([...plain(read('styles/sizes.css')).matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!]));

  it('has the measured sizes: rows of 28 without a gap, 15 px, icons of 16 at 16 and 32, names at 40 and 56', () => {
    const main = plain(read('styles/sizes.css'));
    expect(main).toMatch(/--row-h: 28px;/);
    expect([sizes['--row-inset'], sizes['--row-radius'], sizes['--fs-text']]).toEqual(['8px', '6px', '15px']);
    expect(says('.side-row, .side-head-go')).toContain('gap: 8px; box-sizing: border-box; width: 100%; min-width: 0; height: var(--row-h); margin: 0; padding: 0 8px;');
    expect(list.filter(({ selector, body }) => !selector.startsWith('.side-list.is-pages') && /\.side-row(?:\[[^\]]*\]|:is\([^)]*\)|\.[\w-]+)*(?:,|$)/.test(selector) && /margin(?!: 0;)/.test(body))).toEqual([]);
    expect(says('.side-row, .side-head-go')).toContain('border-radius: var(--row-radius);');
    expect(says('.side-row, .side-head-go')).toContain('font: var(--fw-regular) var(--fs-text)/1.2 var(--font-sans);');
    expect(says('.side-row')).toContain('transition: background-color var(--time-field)');
    expect(says('.side-ic')).toContain('width: 16px; height: 16px;');
    // 8 of the list and 8, 24, 40 or 56 of the row.
    expect(says('.side-list')).toContain('padding: 0 var(--row-inset) 16px;');
    expect([says('.side-sec .side-row'), says('.side-sec .side-kids .side-row'), says('.side-sec .side-kids .side-kids .side-row')]).toEqual(['padding-left: 24px;', 'padding-left: 40px;', 'padding-left: 56px;']);
    expect(says('.side-sec')).toContain('margin-top: 10px;');
    // A list of pages: a little higher and apart, its rows at 16.
    expect(says('.side-list.is-pages .side-row')).toBe('height: var(--nav-item-h); margin-bottom: var(--nav-item-gap); border-radius: var(--nav-item-radius);');
    expect([sizes['--nav-item-h'], sizes['--nav-item-gap'], sizes['--nav-item-radius'], says('.side-list.is-pages .side-sec .side-row')]).toEqual(['28.75px', '4px', '4px', 'padding-left: 8px;']);
    expect(says('.side-row[data-unread]')).toBe('color: var(--sb-fg); font-weight: var(--fw-black);');
  });

  it("what stands behind a name is quiet, and in a Slack theme it has Slack's own muted colour", () => {
    expect(says('.side-row:not([aria-current]) .side-after')).toBe('color: var(--sb-after, var(--sb-muted));');
    // Who is signed in is there to be read: as clear as the name.
    expect(says('.side-row:not([aria-current]) .side-after.is-read')).toBe('color: inherit;');
    expect(read('settings/SettingsView.tsx')).toContain('className="side-after is-read"');
    const slack = rulesOf(read('styles/skins/slack.css')).find(rule => rule.selector === 'body[data-skin^="slack-"] .ide-sidebar')!.body;
    expect(slack).toContain('--sb-after: var(--slk-side-muted);');
    expect(files(/\.css$/).filter(file => /--sb-after:/.test(plain(read(file))))).toEqual(['styles/ide-shell.css', 'styles/skins/slack.css']);
    // The list that stands on a page of Settings, and the tree in a small window's Panel 2, are on the page's ground, with the page's colours.
    expect(rulesOf(read('styles/ide-shell.css')).find(rule => /--sb-after:/.test(rule.body))!.selector).toBe('.page-ld-list, .p2-files');
  });

  it('no page has a row of its own: another stylesheet says where the tree puts one, and nothing about its look', () => {
    const LOOK = /(?:^|[; ])(?:color|background|border|box-shadow|font|padding|margin|gap|(?:min-|max-)?height|width)[\w-]*:/;
    const found = files(/\.css$/).filter(file => !['styles/side-list.css', 'styles/skins/sidebar-ink.css'].includes(file)).flatMap(file => rulesOf(read(file))
      .filter(({ selector, body }) => /\.side-(?:row|sec|head|ic|name|end|caret|list|add|kids)(?![\w-])[^\s>+~]*$/.test(selector) && LOOK.test(body)).map(({ selector }) => `${file} ${selector}`));
    expect(found).toEqual([]);
    const own = files(/\.tsx$/).filter(file => /['"` ]side-row['"` ]/.test(read(file)));
    // The tree and what is found in it: only the rows on screen, with the tree's own keys.
    expect(own).toEqual(['files/FilesView.tsx', 'ui/SideList.tsx']);
  });

  it('is fast with 500 rows: nothing in it looks into a row to find out how the row looks', () => {
    const css = plain(read('styles/side-list.css'));
    // Closed is said on the head, not on the section: that would style all its rows anew.
    expect(css).toContain('[data-closed]');
    expect(css).not.toMatch(/\.side-sec[^\s{]*\[data-closed\]|\[data-closed\] ?>|(?:^|[\s,])\[data-closed\] /m);
    expect(css).not.toMatch(/:has\(|:nth-|:where\(/);
    for (const { selector, body } of list) if (/\.side-row/.test(selector)) expect(body, selector).not.toMatch(/--[\w-]+:/);
  });
});
