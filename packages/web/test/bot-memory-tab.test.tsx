/**
 * A bot's memory as tabs ("Open memory"): Markdown in Preview by default,
 * Source to edit, ⌘S saves through the memory API, the tab is marked
 * unsaved meanwhile, and the picker opens the other memory files.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { BotMemoryTab, orderMemoryFiles } from '../src/bots/BotMemoryTab.js';
import { __resetBotsStoreForTests, refreshBotActivity } from '../src/bots/bots-store.js';
import { isTabDirty } from '../src/workbench/dirty-tabs.js';
import { mockFetch } from './setup.js';
import { choose } from './select.js';

beforeEach(() => { __resetBotsStoreForTests(); });

function installMemory(writes: Array<{ path: string; content: string }>) {
  mockFetch(async (input, init) => {
    const url = String(input);
    if (url === '/api/pa/bots') return new Response(JSON.stringify({ bots: [], agents: [] }));
    if (url === '/api/pa/bots/bot-1/memory') {
      return new Response(JSON.stringify({ dir: '/data/bots/bot-1/memory', files: [
        { path: 'notes/relay.md', size: 10, modifiedAt: 1 },
        { path: 'journal/2026-12-04.md', size: 10, modifiedAt: 1 },
        { path: 'MEMORY.md', size: 10, modifiedAt: 1 },
        { path: 'journal/2026-12-05.md', size: 10, modifiedAt: 1 },
      ] }));
    }
    if (url.startsWith('/api/pa/bots/bot-1/memory/file?path=') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ path: 'MEMORY.md', content: '# Memory of Lead\n\nShip on Fridays.', start_line: 1, end_line: 3, next: null }));
    }
    if (url === '/api/pa/bots/bot-1/memory/file' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { path: string; content: string };
      writes.push(body);
      return Response.json({ ok: true, path: body.path });
    }
    return new Response('{}', { status: 404 });
  });
}

/** The Host gives a file in parts, each with where the next one begins. */
const PARTS = [
  { url: '/api/pa/bots/bot-1/memory/file?path=notes%2Flong.md', body: { content: '# Long\nfirst ', next: { line: 2, column: 6 } } },
  { url: '/api/pa/bots/bot-1/memory/file?path=notes%2Flong.md&line=2&column=6', body: { content: 'line\n', next: { line: 3, column: 0 } } },
  { url: '/api/pa/bots/bot-1/memory/file?path=notes%2Flong.md&line=3&column=0', body: { content: 'the end', next: null } },
];
const longFile = (writes: Array<{ path: string; content: string }>, activity: () => Response | Promise<Response> = () => new Response('{}', { status: 404 })) => mockFetch(async (input, init) => {
  const url = String(input);
  if (init?.method === 'PUT') { writes.push(JSON.parse(String(init.body)) as { path: string; content: string }); return Response.json({ ok: true, path: 'notes/long.md' }); }
  if (url === '/api/pa/bots/bot-1/memory') return Response.json({ files: [{ path: 'notes/long.md', name: 'long.md', isDir: false, size: 25, modifiedAt: 1 }] });
  if (url === '/api/pa/bots/bot-1/activity') return activity();
  const part = PARTS.find(one => one.url === url);
  return part ? Response.json({ path: 'notes/long.md', start_line: 1, end_line: 2, ...part.body }) : new Response('{}', { status: 404 });
});
const longTab = () => (
  <LocaleProvider locale="en"><BotMemoryTab tabId="memory:bot-1:notes/long.md" botId="bot-1" path="notes/long.md" initialMode="source" onOpenFile={vi.fn()} /></LocaleProvider>
);

describe('a file the Host gives in parts', () => {
  it('is shown whole, and saved whole', async () => {
    const writes: Array<{ path: string; content: string }> = [];
    longFile(writes);
    render(longTab());
    const source = await screen.findByTestId('bot-memory-text');
    expect(source).toHaveValue('# Long\nfirst line\nthe end');
    fireEvent.change(source, { target: { value: '# Long\nfirst line\nthe end.' } });
    fireEvent.keyDown(source, { key: 's', metaKey: true });
    await waitFor(() => expect(writes).toEqual([{ path: 'notes/long.md', content: '# Long\nfirst line\nthe end.' }]));
  });

  it('is an error when its next part is no further on, and never half a file', async () => {
    longFile([]);
    const [first] = PARTS;
    mockFetch(async input => (String(input).includes('/memory/file') ? Response.json({ path: 'notes/long.md', ...first!.body }) : Response.json({ files: [] })));
    render(longTab());
    expect(await screen.findByText('notes/long.md could not be read to its end')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-memory-text')).toBeNull();
  });

  it('is read again when the bot changed its memory, but not over what somebody types meanwhile', async () => {
    let changed = 1;
    const view = () => Response.json({ botId: 'bot-1', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 }, memoryUpdatedAt: changed });
    longFile([], view);
    render(longTab());
    const source = await screen.findByTestId('bot-memory-text');
    const news = async (text: string, meanwhile?: () => void) => {
      changed += 1;
      let answer!: () => void;
      mockFetch(input => {
        const url = String(input);
        if (url.endsWith('/activity')) return Promise.resolve(view());
        if (!url.includes('/memory/file')) return Promise.resolve(Response.json({ files: [] }));
        return new Promise<Response>(resolve => { answer = () => resolve(Response.json({ path: 'notes/long.md', content: text, next: null })); });
      });
      await act(() => refreshBotActivity('bot-1'));
      await waitFor(() => expect(answer).toBeDefined());
      meanwhile?.();
      await act(async () => { answer(); });
    };
    await news('written by the bot');
    expect(source).toHaveValue('written by the bot');
    await news('and once more', () => fireEvent.change(source, { target: { value: 'written by the bot and me' } }));
    expect(source).toHaveValue('written by the bot and me');
    expect(screen.getByTestId('bot-memory-unsaved')).toBeInTheDocument();
  });
});

describe('bot memory tab', () => {
  it('lists MEMORY.md first, then the journal newest first, then notes', () => {
    expect(orderMemoryFiles([
      { path: 'notes/a.md', size: 1, modifiedAt: 1 },
      { path: 'journal/2026-12-04.md', size: 1, modifiedAt: 1 },
      { path: 'MEMORY.md', size: 1, modifiedAt: 1 },
      { path: 'journal/2026-12-05.md', size: 1, modifiedAt: 1 },
    ]).map(file => file.path)).toEqual(['MEMORY.md', 'journal/2026-12-05.md', 'journal/2026-12-04.md', 'notes/a.md']);
  });

  it('previews Markdown, edits in Source, marks the tab unsaved and saves on ⌘S', async () => {
    const writes: Array<{ path: string; content: string }> = [];
    installMemory(writes);
    const onOpenFile = vi.fn();
    render(
      <LocaleProvider locale="en">
        <BotMemoryTab tabId="memory:bot-1:MEMORY.md" botId="bot-1" path="MEMORY.md" onOpenFile={onOpenFile} />
      </LocaleProvider>,
    );
    // Preview first: the heading is rendered, not shown as "# …".
    expect(await screen.findByRole('heading', { name: 'Memory of Lead' })).toBeInTheDocument();
    expect(screen.getByTestId('bot-memory-preview')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByTestId('bot-memory-source'));
    const source = screen.getByTestId('bot-memory-text');
    fireEvent.change(source, { target: { value: '# Memory of Lead\n\nShip on Thursdays.' } });
    expect(screen.getByTestId('bot-memory-unsaved')).toBeInTheDocument();
    expect(isTabDirty('memory:bot-1:MEMORY.md')).toBe(true);

    fireEvent.keyDown(source, { key: 's', metaKey: true });
    await waitFor(() => expect(writes).toEqual([{ path: 'MEMORY.md', content: '# Memory of Lead\n\nShip on Thursdays.' }]));
    expect(await screen.findByTestId('bot-memory-saved')).toHaveTextContent('Saved');
    expect(isTabDirty('memory:bot-1:MEMORY.md')).toBe(false);

    // The picker opens another memory file as its own tab.
    choose(screen.getByTestId('bot-memory-pick'), 'journal/2026-12-05.md');
    expect(onOpenFile).toHaveBeenCalledWith('journal/2026-12-05.md');
  });
});
