import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearScopeMemory, loadHostDrafts, readDraft, scopeKey, writeDraft } from '../src/conversations/scope-memory.js';
import { NO_PARTS } from '../src/im-composer/model.js';

const empty = { text: '', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] };

beforeEach(() => {
  vi.useFakeTimers();
  clearScopeMemory();
});

afterEach(() => {
  clearScopeMemory();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Host draft persistence', () => {
  it('hydrates Host drafts and keeps edits made while loading', async () => {
    let answer!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { answer = resolve; })));
    const loading = loadHostDrafts();
    writeDraft('c1', { ...empty, text: 'new local edit' });
    answer(new Response(JSON.stringify({ drafts: [
      { conversation_id: 'c1', root_id: null, body: 'stale Host text', updated_at: '2026-01-01T00:00:00.000Z' },
      { conversation_id: 'c2', root_id: 'root', body: 'saved thread', updated_at: '2026-01-01T00:00:00.000Z' },
    ] }), { status: 200 }));
    await loading;
    // Both stay (v0.8.5): the words the Host had were nowhere in this window, and would be gone.
    expect(readDraft('c1').text).toBe('stale Host text\n\nnew local edit');
    expect(readDraft(scopeKey('c2', 'root')).text).toBe('saved thread');
  });

  it('debounces writes and clears a sent draft on the Host', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ drafts: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    writeDraft('c1', { ...empty, text: 'first' });
    writeDraft('c1', { ...empty, text: 'latest' });
    await vi.advanceTimersByTimeAsync(299);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/im/drafts', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ conversation_id: 'c1', root_id: null, body: 'latest' }) }));
    writeDraft('c1', empty);
    await vi.advanceTimersByTimeAsync(300);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/im/drafts', expect.objectContaining({ body: JSON.stringify({ conversation_id: 'c1', root_id: null, body: '' }) }));
  });

  it('keeps local updates when Host synchronization fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    writeDraft('c1', { ...empty, text: 'offline draft' });
    await vi.advanceTimersByTimeAsync(300);
    expect(readDraft('c1').text).toBe('offline draft');
  });
});
