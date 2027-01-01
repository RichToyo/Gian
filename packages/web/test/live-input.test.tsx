/**
 * Fields whose words are used while somebody types, and input methods (v0.8.6):
 * a word that is still being written shows in its field and does nothing else;
 * done, it counts once; its keys are the input method's. First the field
 * itself, then every place that has one, then that no other place has its own.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GianBrowserApi, GianBrowserState } from '@gian/shared';
import { BrowserPanel } from '../src/components/BrowserPanel.js';
import { CommandPalette } from '../src/components/CommandPalette.js';
import { EmojiPicker } from '../src/components/composer/EmojiPicker.js';
import { loadEmoji } from '../src/components/composer/emoji.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationFind } from '../src/transcript/ConversationFind.js';
import { LiveInput, MenuProvider, SearchInput, useMenuButton } from '../src/ui/index.js';
import { ENGINES, WORDS, compose, finish, imeKey } from './input-method.js';
import { createOperationHarness } from './operation-test-utils.js';
import { mockFetch } from './setup.js';

beforeAll(async () => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; await loadEmoji(); });
beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as { gianDesktop?: unknown }).gianDesktop; });

describe('the field', () => {
  function Here({ heard, keys, around, start = '' }: { heard: (value: string) => void; keys?: (key: string) => void; around?: (key: string) => void; start?: string }) {
    const [value, setValue] = useState(start);
    return <div onKeyDown={event => around?.(event.key)}><LiveInput aria-label="Words" value={value} onValueChange={next => { heard(next); setValue(next); }} onKeyDown={event => keys?.(event.key)} /></div>;
  }
  const field = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Words' });

  for (const engine of ENGINES) for (const [language, { steps, word }] of Object.entries(WORDS)) {
    it(`shows a ${language} word while it is written, and says it once (${engine})`, () => {
      const heard = vi.fn();
      render(<Here heard={heard} start="a " />);
      compose(field(), steps);
      expect(field()).toHaveValue(`a ${steps.at(-1)}`);
      expect(heard).not.toHaveBeenCalled();
      finish(field(), `a ${word}`, 'Enter', engine);
      expect(heard.mock.calls).toEqual([[`a ${word}`]]);
      expect(field()).toHaveValue(`a ${word}`);
    });
  }

  for (const engine of ENGINES) {
    it(`takes the marked text as it is when another input source is chosen (${engine})`, () => {
      const heard = vi.fn();
      render(<Here heard={heard} />);
      compose(field(), ['n', 'ni']);
      finish(field(), 'ni', null, engine);
      expect(heard.mock.calls).toEqual([['ni']]);
      // And the plain letters after it, each at once.
      fireEvent.change(field(), { target: { value: 'nix' } });
      expect(heard.mock.calls).toEqual([['ni'], ['nix']]);
    });

    it(`has changed nothing when the word is dropped (${engine})`, () => {
      const heard = vi.fn();
      render(<Here heard={heard} start="cart" />);
      compose(field(), ['n', 'ni']);
      finish(field(), 'cart', 'Escape', engine);
      expect(heard).not.toHaveBeenCalled();
      expect(field()).toHaveValue('cart');
    });

    it(`leaves the keys to the input method, for everything around the field too (${engine})`, () => {
      const keys = vi.fn(), around = vi.fn(), page = vi.fn();
      document.addEventListener('keydown', page);
      try {
        render(<Here heard={() => {}} keys={keys} around={around} />);
        compose(field(), ['n', 'ni']);
        for (const key of ['ArrowDown', 'ArrowUp', 'Escape', 'Enter', 'Tab']) imeKey(field(), key);
        finish(field(), WORDS.chinese.word, 'Enter', engine);
        for (const heard of [keys, around, page]) expect(heard).not.toHaveBeenCalled();
        fireEvent.keyDown(field(), { key: 'Enter', keyCode: 13 });
        expect(keys.mock.calls).toEqual([['Enter']]);
        expect(around).toHaveBeenCalledTimes(1);
        expect(page).toHaveBeenCalledTimes(1);
      } finally { document.removeEventListener('keydown', page); }
    });
  }

  it('keeps the word when somebody leaves the field in the middle of it', () => {
    const heard = vi.fn();
    render(<Here heard={heard} />);
    field().focus();
    compose(field(), ['n', 'ni']);
    act(() => field().blur());
    expect(heard.mock.calls).toEqual([['ni']]);
    expect(field()).toHaveValue('ni');
  });

  it('draws only itself while the word is written', () => {
    let drawn = 0;
    function Page() { drawn += 1; const [value, setValue] = useState(''); return <LiveInput aria-label="Words" value={value} onValueChange={setValue} />; }
    render(<Page />);
    const before = drawn;
    compose(field(), WORDS.chinese.steps);
    expect(drawn).toBe(before);
    finish(field(), WORDS.chinese.word, null);
    expect(drawn).toBe(before + 1);
  });
});

/** One place with such a field: what it asked for so far, by its words. */
interface Place { field: () => HTMLInputElement; used: () => string[]; closed?: () => boolean; submitted?: () => string[] }
const { word } = WORDS.chinese;
const inApp = (node: React.ReactNode) => <LocaleProvider locale="en">{node}</LocaleProvider>;
const page: GianBrowserState = { url: 'https://docs.example.test/', title: 'Docs', loading: false, canGoBack: false, canGoForward: false, canOpenExternal: true, inspecting: false, zoomFactor: 1 };
function browserHere() {
  const known: Record<string, unknown> = { getState: async () => page, getFind: async () => null, navigate: vi.fn(async (_id: string, url: string) => ({ ...page, url })), findInPage: vi.fn(async () => {}),
    listTabs: async () => ({ revision: 1, tabs: [] }), listDownloads: async () => ({ revision: 0, downloads: [] }), listPermissionRequests: async () => ({ revision: 0, requests: [] }), listExtensions: async () => ({ revision: 0, extensions: [] }) };
  const browser = new Proxy(known, { get: (all, name: string) => all[name] ?? (name.startsWith('subscribe') ? () => () => {} : async () => page) }) as unknown as GianBrowserApi;
  (window as unknown as { gianDesktop: unknown }).gianDesktop = { browser };
  render(inApp(<BrowserPanel tabId="tab" visible contextTargetSessionId={null} />), { wrapper: createOperationHarness().wrapper });
  return known as { navigate: ReturnType<typeof vi.fn>; findInPage: ReturnType<typeof vi.fn> };
}

const PLACES: Record<string, () => Promise<Place>> = {
  'Search': async () => {
    const asked: string[] = [], close = vi.fn(), pick = vi.fn();
    mockFetch(async input => { const url = new URL(typeof input === 'string' ? input : input.url, 'https://gian.example.test'); if (url.searchParams.has('q')) asked.push(url.searchParams.get('q')!); return Response.json({ results: [], next_cursor: null, index_revision: 'r', coverage: { state: 'ready', complete: true, indexed: 1, pending: 0 } }); });
    render(inApp(<CommandPalette open onClose={close} sessions={[]} workspaces={[]} context={{ hasActiveSession: true, workbenchActive: true, canGoBack: true, canGoForward: false, inspectorAvailable: true, browserAvailable: true }}
                                 onNavigate={pick} onOpenSetting={pick} onCommand={pick} conversations={[{ id: 'build', title: 'Build', icon: '#' }]} conversationsFirst onOpenConversation={pick} onOpenMessage={pick} />));
    return { field: () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Search' }), used: () => [...new Set(asked)], closed: () => close.mock.calls.length > 0, submitted: () => pick.mock.calls.map(String) };
  },
  'the address of the Browser': async () => {
    const browser = browserHere();
    const field = await screen.findByLabelText<HTMLInputElement>('Browser address');
    await waitFor(() => expect(field).toHaveValue(page.url));
    act(() => field.focus());
    fireEvent.change(field, { target: { value: '' } });
    // Nothing looks for an address while it is typed; the word counts when it is sent.
    return { field: () => field, used: () => [], submitted: () => browser.navigate.mock.calls.map(call => String(call[1])) };
  },
  'find in a web page': async () => {
    const browser = browserHere();
    fireEvent.click(await screen.findByRole('button', { name: 'More Browser actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Find/ }));
    const field = () => screen.getByLabelText<HTMLInputElement>('Find text');
    await waitFor(() => expect(field()).toBeInTheDocument());
    return { field, used: () => browser.findInPage.mock.calls.map(call => String(call[1])), closed: () => screen.queryByLabelText('Find text') === null };
  },
  'find in a conversation': async () => {
    const asked: string[] = [];
    mockFetch(async (input, init) => { const url = typeof input === 'string' ? input : input.url; if (url.includes('/find')) asked.push(new URL(url, 'https://gian.example.test').searchParams.get('q') ?? String((JSON.parse(String(init?.body ?? '{}')) as { query?: string }).query)); return Response.json({ matches: [], next_cursor: null, query_revision: 'q', total: 0, total_complete: true, coverage: { state: 'ready', complete: true, indexed: 1, pending: 0 } }); });
    const Here = () => { const scope = useRef<HTMLDivElement>(null); return <div className="cv-chat"><div ref={scope} /><ConversationFind sessionId="s-1" scopeRef={scope} items={[]} onActiveChange={() => {}} /></div>; };
    render(inApp(<Here />));
    fireEvent.keyDown(document.body, { key: 'f', metaKey: true });
    await screen.findByTestId('conversation-find');
    return { field: () => screen.getByTestId('conversation-find').querySelector('input')!, used: () => asked, closed: () => screen.queryByTestId('conversation-find') === null };
  },
  'the filter of a menu': async () => {
    const pick = vi.fn();
    const entries = ['main', 'release', `fix/${word}`, 'ni/hao'].map(label => ({ id: label, label, onSelect: () => pick(label) }));
    const Here = () => { const menu = useMenuButton(() => entries, { label: 'Branches', filter: { placeholder: 'Find a branch', empty: 'None' } }); return <><button type="button" {...menu.button}>open</button>{menu.menu}</>; };
    render(inApp(<MenuProvider><Here /></MenuProvider>));
    fireEvent.click(screen.getByRole('button', { name: 'open' }));
    const field = () => screen.getByPlaceholderText<HTMLInputElement>('Find a branch');
    const shown = () => screen.queryAllByRole('menuitem').map(row => row.textContent!);
    return { field, used: () => (shown().length === entries.length ? [] : [shown().join()]), closed: () => screen.queryByPlaceholderText('Find a branch') === null, submitted: () => pick.mock.calls.map(String) };
  },
  'the emoji': async () => {
    const pick = vi.fn(), close = vi.fn();
    const Here = () => { const anchor = useRef<HTMLButtonElement>(null); return <><button ref={anchor} type="button">open</button><EmojiPicker anchor={anchor} label="Emoji" onPick={pick} onClose={close} /></>; };
    render(inApp(<Here />));
    const all = () => document.querySelectorAll('[data-at], .emoji-section').length;
    await waitFor(() => expect(all()).toBeGreaterThan(5));
    const before = all();
    return { field: () => screen.getByRole<HTMLInputElement>('combobox'), used: () => (all() === before ? [] : [String(all())]), closed: () => close.mock.calls.length > 0, submitted: () => pick.mock.calls.map(String) };
  },
  'a list with a search of its own': async () => {
    const heard = vi.fn(), enter = vi.fn();
    const Here = () => { const [value, setValue] = useState(''); return <SearchInput placeholder="Members" value={value} onValueChange={next => { heard(next); setValue(next); }} onEnter={enter} />; };
    render(inApp(<Here />));
    return { field: () => screen.getByRole<HTMLInputElement>('searchbox'), used: () => heard.mock.calls.map(String), submitted: () => enter.mock.calls.map(() => 'sent') };
  },
};

describe('every place that looks for something while somebody types', () => {
  for (const [name, open] of Object.entries(PLACES)) {
    it(`${name}: waits for the word, and its keys do nothing but write it`, async () => {
      const { field, used, closed, submitted } = await open();
      const before = used().length;
      compose(field(), WORDS.chinese.steps);
      for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) imeKey(field(), key);
      // Long enough for every wait between two letters.
      await act(() => new Promise(done => setTimeout(done, 260)));
      expect(field()).toHaveValue('ni hao');
      expect(used().slice(before)).toEqual([]);
      expect(submitted?.() ?? []).toEqual([]);
      expect(closed?.() ?? false).toBe(false);
      finish(field(), word, 'Enter', 'safari');
      expect(field()).toHaveValue(word);
      if (name !== 'the address of the Browser') await waitFor(() => expect(used().length).toBeGreaterThan(before));
      await act(() => new Promise(done => setTimeout(done, 260)));
      if (name !== 'the address of the Browser') expect(used().slice(before)).toHaveLength(1);
      expect(submitted?.() ?? []).toEqual([]);
      expect(closed?.() ?? false).toBe(false);
    });
  }

  it('the address goes out once, with the whole word, with an Enter of its own', async () => {
    const { field, submitted } = await PLACES['the address of the Browser']!();
    compose(field(), ['e', 'ex']);
    finish(field(), 'example.test', 'Enter');
    expect(submitted!()).toEqual([]);
    fireEvent.keyDown(field(), { key: 'Enter', keyCode: 13 });
    fireEvent.submit(field().form!);
    await waitFor(() => expect(submitted!()).toEqual(['https://example.test/']));
  });
});

describe('no other rule', () => {
  const src = join(import.meta.dirname, '../src');
  const files = (readdirSync(src, { recursive: true }) as string[]).filter(file => /\.tsx?$/.test(file)).map(file => ({ file: file.replaceAll('\\', '/'), text: readFileSync(join(src, file), 'utf8') }));

  it('asks in one way whose key it is; only the message box, which is no field, knows more', () => {
    const own = files.filter(({ text }) => /\.isComposing\b(?!\()|keyCode === 229/.test(text)).map(({ file }) => file).sort();
    expect(own).toEqual(['components/Composer.tsx', 'components/composer/editor-plugins.ts', 'ui/LiveInput.tsx', 'views/new-session-view.tsx']);
  });

  it('has no field that looks for something without it', () => {
    /** The attributes of a tag, however many braces and tags stand in them. */
    const attributes = (text: string, from: number) => {
      let depth = 0;
      for (let at = from; at < text.length; at += 1) {
        if (text[at] === '{') depth += 1;
        else if (text[at] === '}') depth -= 1;
        else if (text[at] === '>' && depth === 0) return text.slice(from, at);
      }
      return text.slice(from);
    };
    const wrong: string[] = [];
    let live = 0;
    for (const { file, text } of files) {
      for (const { index } of text.matchAll(/<(?:input|Input|LiveInput|SearchInput)\b/g)) {
        const tag = attributes(text, index);
        if (/onValueChange=/.test(tag)) live += 1;
        else if (/type="search"|onChange=\{[^]*?set(?:Query|Address|Find|Filter|Search|Needle|Term)\w*\(/.test(tag)) wrong.push(`${file}: ${tag.slice(0, 80)}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(live).toBeGreaterThan(14);
  });
});
