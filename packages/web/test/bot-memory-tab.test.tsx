/**
 * A bot's memory as tabs ("Open memory"): Markdown in Preview by default,
 * Source to edit, ⌘S saves through the memory API, the tab is marked
 * unsaved meanwhile, and the picker opens the other memory files.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { BotMemoryTab, orderMemoryFiles } from '../src/bots/BotMemoryTab.js';
import { isTabDirty } from '../src/workbench/dirty-tabs.js';
import { mockFetch } from './setup.js';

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
      return new Response(JSON.stringify({ path: 'MEMORY.md', content: '# Memory of Lead\n\nShip on Fridays.', modifiedAt: 1 }));
    }
    if (url === '/api/pa/bots/bot-1/memory/file' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { path: string; content: string };
      writes.push(body);
      return new Response(JSON.stringify({ path: body.path, size: body.content.length, modifiedAt: 2 }));
    }
    return new Response('{}', { status: 404 });
  });
}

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
    expect(screen.getByTestId('bot-memory-preview')).toHaveAttribute('aria-pressed', 'true');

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
    fireEvent.change(screen.getByTestId('bot-memory-pick'), { target: { value: 'journal/2026-12-05.md' } });
    expect(onOpenFile).toHaveBeenCalledWith('journal/2026-12-05.md');
  });
});
