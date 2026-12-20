import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomeState } from '../src/conversations/home-model.js';
import { hostImExtras } from '../src/conversations/host-im-extras.js';
import { unsupportedLocalImExtras, type LocalImExtras, type LocalMention } from '../src/conversations/local-im-extras.js';

const message = {
  id: 'm1', conversation_id: 'c1', sender_member_id: 'member1', root_id: null,
  body: 'original', mentions: [], reply_count: 0, last_reply_at: null,
  created_at: '2026-01-01T00:00:00.000Z', edited_at: '2026-01-01T00:01:00.000Z',
};
const member = { id: 'member1', kind: 'bot', status: 'active', handle: 'helper', display_name: 'Helper', host_label: null, is_local: true };

afterEach(() => vi.unstubAllGlobals());

describe('Host IM extras', () => {
  it('loads owner mentions from Home rather than the mention autocomplete route', async () => {
    const mention = { ...message, edited_at: null };
    const fetchMock = vi.fn((url: string) => {
      const body = url.endsWith('/conversations/c1') ? { members: [member] } : {
        items: [
          { id: 'home-m1', kind: 'mention', conversation_id: 'c1', message: mention, done: false },
          { id: 'home-m2', kind: 'thread_reply', conversation_id: 'c1', message: { ...mention, id: 'm2' }, done: false },
          { id: 'home-m3', kind: 'mention', conversation_id: 'c1', message: { ...mention, id: 'm3' }, done: true },
        ],
      };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(hostImExtras.mentions()).resolves.toEqual([{
      id: 'home-m1', channelId: 'c1', rootId: null, entryId: 'm1',
      author: { kind: 'bot', id: 'member1', name: 'Helper' }, text: 'original', at: Date.parse(message.created_at),
    }]);
    expect(fetchMock).toHaveBeenCalledWith('/api/im/home', expect.objectContaining({ method: 'GET' }));
    expect(fetchMock).not.toHaveBeenCalledWith('/api/im/mentions', expect.anything());
  });

  it('edits messages through the Host endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: { ...message, body: 'revised' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(hostImExtras.edit('c1', 'm1', 'revised')).resolves.toEqual({ entryId: 'm1', text: 'revised', editedAt: Date.parse(message.edited_at) });
    expect(fetchMock).toHaveBeenCalledWith('/api/im/conversations/c1/messages/m1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ body: 'revised' }) }));
  });

  it('deletes messages through the Host DELETE endpoint via hostFetch (JSON and 204)', async () => {
    const deletedAt = '2026-01-01T00:05:00.000Z';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: { ...message, deleted_at: deletedAt } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(hostImExtras.delete('c1', 'm1')).resolves.toEqual({ entryId: 'm1', deletedAt: Date.parse(deletedAt) });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/im/conversations/c1/messages/m1',
      expect.objectContaining({ method: 'DELETE', credentials: 'same-origin', cache: 'no-store' }),
    );

    const noContent = await hostImExtras.delete('c1', 'm2');
    expect(noContent.entryId).toBe('m2');
    expect(noContent.deletedAt).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/im/conversations/c1/messages/m2',
      expect.objectContaining({ method: 'DELETE', credentials: 'same-origin', cache: 'no-store' }),
    );

    await expect(hostImExtras.delete('c1', 'm3')).rejects.toThrow('IM request failed (403)');
  });

  it('loads and saves Later items with Host wire conversion', async () => {
    const later = { id: 'l1', conversation_id: 'c1', message, saved_at: '2026-01-01T00:02:00.000Z', done: false };
    const fetchMock = vi.fn((url: string) => {
      const body = url.endsWith('/conversations/c1') ? { members: [member] } : { items: [later] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const items = await hostImExtras.laterItems();
    expect(items[0]).toMatchObject({ id: 'l1', channelId: 'c1', entryId: 'm1', text: 'original', author: { kind: 'bot', name: 'Helper' } });
    await hostImExtras.saveLater(items[0]!);
    expect(fetchMock).toHaveBeenCalledWith('/api/im/later', expect.objectContaining({ method: 'POST', body: JSON.stringify({ conversation_id: 'c1', message_id: 'm1', saved: true }) }));
  });

  it('sends merged forwards using source message IDs', async () => {
    const input = {
      target: { channelId: 'c2', rootId: null }, note: 'FYI', mentionedBotIds: [],
      source: { channelId: 'c1', title: 'Build', kind: 'group' as const },
      messages: [{ entryId: 'm1', author: { kind: 'bot' as const, id: 'member1', name: 'Helper' }, at: 1, text: 'original' }],
    };
    const forwarded = { ...message, edited_at: null, forward: { source_conversation_id: 'c1', source_title: 'Build', messages: [{ sender_member_id: 'member1', body: 'original', created_at: message.created_at }] } };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: forwarded }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(hostImExtras.forward(input)).resolves.toMatchObject({ id: 'm1', note: 'FYI', messages: [{ entryId: 'm1', text: 'original' }] });
    expect(fetchMock).toHaveBeenCalledWith('/api/im/forward', expect.objectContaining({ method: 'POST', body: JSON.stringify({ source_conversation_id: 'c1', message_ids: ['m1'], destination_conversation_id: 'c2', note: 'FYI' }) }));
  });

  it('translates IM V2 messages and surfaces sanitized Host error messages', async () => {
    const channelId = '01797687083731822450-XSN5DIBRI77LEKZFL2WMRDEA7L';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ text: '[zh-CN] Hello world', targetLanguage: 'zh-CN' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Configure an OpenAI API key first.' }), { status: 409 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(hostImExtras.translate({
      channelId,
      entryId: '01797688820681541594-R4KDAPBTNZ52FQCW5E3WDF5W2Y',
      text: 'Hello world',
      purpose: 'read',
      to: 'zh-CN',
    })).resolves.toEqual({ text: '[zh-CN] Hello world', from: '', to: 'zh-CN' });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `/api/im/${encodeURIComponent(channelId)}/translation/requests`,
      expect.objectContaining({ method: 'POST', credentials: 'same-origin', cache: 'no-store' }),
    );

    await expect(hostImExtras.translate({
      channelId,
      entryId: '01797688820681541594-R4KDAPBTNZ52FQCW5E3WDF5W2Y',
      text: 'Hello world',
      purpose: 'read',
      to: 'zh-CN',
    })).rejects.toThrow('Configure an OpenAI API key first.');
  });

  it('HomeState queues a follow-up mentions refresh when invalidated mid-flight', async () => {
    const staleMention: LocalMention = {
      id: 'mention-m1',
      channelId: 'c1',
      rootId: null,
      entryId: 'm1',
      author: { kind: 'bot', id: 'member1', name: 'Helper' },
      text: '@toyo please check',
      at: 1,
    };
    let resolveFirst!: (rows: LocalMention[]) => void;
    const firstFetch = new Promise<LocalMention[]>(resolve => { resolveFirst = resolve; });
    const mentions = vi.fn<() => Promise<LocalMention[]>>()
      .mockImplementationOnce(() => firstFetch)
      .mockResolvedValueOnce([]);
    const extras: LocalImExtras = {
      ...unsupportedLocalImExtras,
      supports: cap => cap === 'mentions',
      mentions,
    };
    const home = new HomeState(extras);
    const p1 = home.load();
    // Simulate AckRead / channels.changed firing while the earlier fetch is still in flight.
    void home.load();
    resolveFirst([staleMention]);
    await p1;
    await vi.waitFor(() => {
      expect(mentions).toHaveBeenCalledTimes(2);
      expect(home.snapshot.mentions).toEqual([]);
    });
  });
});
