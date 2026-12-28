// v0.8.5: nothing you wrote in a conversation is lost when the app closes, at
// whatever moment: words of the last 300 ms, files, pastes, whom you meant,
// "Also send", and messages that never arrived. A new window is a new copy of
// the modules that hold drafts, over the same browser storage.
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_PARTS, type ImParts } from '../src/im-composer/model.js';

const host = vi.fn<(path: string, method?: string, body?: unknown) => Promise<unknown>>();
vi.mock('../src/api.js', async original => ({ ...await original<typeof import('../src/api.js')>(), imRequest: (...args: [string]) => host(...args) }));

type Memory = typeof import('../src/conversations/scope-memory.js');
/** The app opened again: everything that was only in memory is gone. */
const windows: Memory[] = [];
async function openWindow(): Promise<Memory> {
  vi.resetModules();
  const memory = await import('../src/conversations/scope-memory.js');
  windows.push(memory);
  return memory;
}
const upload = (state: 'ready' | 'uploading') => ({ id: `u-${state}`, kind: 'image' as const, source: 'paste' as const, name: `${state}.png`, mime: 'image/png', size: 4, previewUrl: 'blob:here', state, path: state === 'ready' ? '/store/ready.png' : null, error: null });
const PARTS: ImParts = {
  uploads: [upload('ready'), upload('uploading')],
  pastes: [{ type: 'pastedText', id: 'p1', text: 'a long paste', lineCount: 1, byteSize: 12 }],
  paths: [{ type: 'file', id: 'f1', path: '/home/me/a.ts', name: 'a.ts' }],
};

beforeEach(() => { localStorage.clear(); host.mockReset(); host.mockImplementation(async path => (path === 'drafts' ? { drafts: [] } : {})); });
afterEach(() => {
  // A window that is closed writes nothing any more, also not what it was about to.
  for (const memory of windows.splice(0)) memory.clearScopeMemory();
  vi.useRealTimers();
  vi.resetModules();
});

describe('a draft after a restart', () => {
  it('is there with its files, pastes, mentions and "Also send", also when the app closed at once', async () => {
    const before = await openWindow();
    before.writeDraft(before.scopeKey('build', 'root'), { text: 'half a thou', also: true, parts: PARTS, key: null, mentionedBotIds: ['inbox'] });
    const after = await openWindow();
    const draft = after.readDraft(after.scopeKey('build', 'root'));
    expect(draft).toMatchObject({ text: 'half a thou', also: true, mentionedBotIds: ['inbox'], parts: { pastes: PARTS.pastes, paths: PARTS.paths } });
    // A picture from the last window has no preview any more; one that was on its way says so, and can be taken off.
    expect(draft.parts.uploads.map(({ name, state, previewUrl }) => [name, state, previewUrl])).toEqual([['ready.png', 'ready', null], ['uploading.png', 'failed', null]]);
    expect(before.scopeKey('build', 'root')).toBe(after.scopeKey('build', 'root'));
  });

  /** Words this browser wrote and told the Host, then others it could not tell any more. The Host answers the next window with `body`. */
  async function closedAfter(told: string, last: string, body: string | null, updated = '2026-12-20T00:00:00Z'): Promise<Memory> {
    vi.useFakeTimers({ now: Date.parse('2026-12-10T00:00:00Z') });
    const before = await openWindow();
    const words = (text: string) => before.writeDraft('build', { text, also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
    if (told) { words(told); await vi.advanceTimersByTimeAsync(300); }
    words(last);
    vi.clearAllTimers();
    host.mockClear();
    host.mockImplementation(async (_path, method) => (method === 'PUT' ? {} : { drafts: body === null ? [] : [{ conversation_id: 'build', root_id: null, body, updated_at: updated }] }));
    const after = await openWindow();
    await after.hostDraftsReady;
    await vi.advanceTimersByTimeAsync(300);
    return after;
  }
  const told = () => host.mock.calls.flatMap(([, method, body]) => (method === 'PUT' && (body as { root_id: string | null }).root_id === null ? [(body as { body: string }).body] : []));

  it.each([
    ['typed on', 'the first words', 'the first words and more'],
    ['taken words out', 'the first words', 'the first'],
    ['written others', 'the first words', 'something else'],
  ])('is as you left it when you had %s, and the Host gets it', async (_what, first, last) => {
    // The Host still has what it was told: these words came from those.
    const after = await closedAfter(first, last, first);
    expect(after.readDraft('build').text).toBe(last);
    expect(told()).toEqual([last]);
  });

  it('stays gone when you sent it, or took all of it out, right before the app closed', async () => {
    const after = await closedAfter('on its way', '', 'on its way');
    expect(after.readDraft('build').text).toBe('');
    expect(told()).toEqual(['']);
    await vi.advanceTimersByTimeAsync(300);
    expect(Object.keys(localStorage).filter(key => key.startsWith('gian.im.'))).toEqual([]);
  });

  it.each([
    ['later', '2026-12-20T00:00:00Z', 'typed here\n\nwritten on the phone'],
    ['earlier', '2026-12-01T00:00:00Z', 'written on the phone\n\ntyped here'],
  ])('keeps both, the older words first, when others were written elsewhere %s', async (_when, updated, both) => {
    const after = await closedAfter('', 'typed here', 'written on the phone', updated);
    expect(after.readDraft('build').text).toBe(both);
    expect(told()).toEqual([both]);
  });

  it('is not doubled where the Host had only a part of it, or already more', async () => {
    expect((await closedAfter('', 'the whole sentence', 'the whole')).readDraft('build').text).toBe('the whole sentence');
    localStorage.clear();
    expect((await closedAfter('', 'the whole', 'the whole sentence')).readDraft('build').text).toBe('the whole sentence');
  });

  it('keeps what you type in the first moment, before the Host has answered', async () => {
    let answer!: (value: unknown) => void;
    host.mockImplementation((_path, method) => (method === 'PUT' ? Promise.resolve({}) : new Promise(resolve => { answer = resolve; })));
    const now = await openWindow();
    now.writeDraft('build', { text: 'typed at once', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
    answer({ drafts: [{ conversation_id: 'build', root_id: null, body: 'from yesterday', updated_at: '2026-01-01T00:00:00Z' }] });
    await now.hostDraftsReady;
    expect(now.readDraft('build').text).toBe('from yesterday\n\ntyped at once');
  });

  it('writes files and pastes only when they change, not with every letter', async () => {
    const now = await openWindow();
    const written = vi.spyOn(Storage.prototype, 'setItem');
    const type = (text: string, parts: ImParts) => now.writeDraft('build', { text, also: false, parts, key: null, mentionedBotIds: [] });
    for (const text of ['h', 'he', 'hey']) type(text, PARTS);
    expect(written.mock.calls.filter(([, value]) => value.includes('a long paste'))).toHaveLength(1);
    expect(written.mock.calls.filter(([key]) => key.startsWith('gian.im.draft'))).toHaveLength(3);
    type('hey', { ...PARTS, uploads: [] });
    expect(written.mock.calls.filter(([, value]) => value.includes('a long paste'))).toHaveLength(2);
    written.mockRestore();
    expect((await openWindow()).readDraft('build')).toMatchObject({ text: 'hey', parts: { ...PARTS, uploads: [] } });
  });

  it('follows the Host where that has the newer words: written, or sent, somewhere else', async () => {
    vi.useFakeTimers();
    const before = await openWindow();
    for (const scope of ['changed', 'sent']) before.writeDraft(scope, { text: 'known to the Host', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
    await vi.advanceTimersByTimeAsync(300);
    let answer!: (value: unknown) => void;
    host.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const after = await openWindow();
    // Until the Host answers, what this browser kept.
    expect(after.readDraft('changed').text).toBe('known to the Host');
    answer({ drafts: [{ conversation_id: 'changed', root_id: null, body: 'written on the phone', updated_at: '2026-12-20T00:00:00Z' }] });
    await after.hostDraftsReady;
    expect(after.readDraft('changed').text).toBe('written on the phone');
    expect(after.readDraft('sent').text).toBe('');
  });

  it('is forgotten once it was sent', async () => {
    const before = await openWindow();
    const words = { text: 'on its way', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] };
    before.writeDraft('build', words);
    before.writeDraft('build', { ...words, text: '' });
    const after = await openWindow();
    expect(after.readDraft('build').text).toBe('');
  });

  it('keeps the words where the browser has no room for a big paste', async () => {
    const before = await openWindow();
    const real = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (value.includes('a long paste')) throw new DOMException('full', 'QuotaExceededError');
      real.call(this, key, value);
    });
    before.writeDraft('build', { text: 'the words at least', also: false, parts: PARTS, key: null, mentionedBotIds: [] });
    full.mockRestore();
    expect((await openWindow()).readDraft('build').text).toBe('the words at least');
  });
});

describe('a message that never arrived', () => {
  async function send(deliver: () => Promise<unknown>) {
    const { useImOutbox } = await import('../src/im-composer/outbox.js');
    function Here() {
      const outbox = useImOutbox('build', deliver, true);
      return (
        <>
          <button type="button" onClick={() => { void outbox.deliver({ text: 'did you get this?', also: false, clientKey: 'web-1', parts: NO_PARTS, mentionedBotIds: ['inbox'] }); }}>send</button>
          {outbox.items.map(item => <button key={item.id} type="button" data-testid="unsent" data-state={item.state} data-error={item.error} onClick={() => { void outbox.retry(item.id); }}>{item.send.text}</button>)}
        </>
      );
    }
    return render(<Here />);
  }

  it.each([
    ['refused', () => Promise.reject(new Error('offline')), 'offline'],
    ['still on its way when the app closed', () => new Promise(() => {}), 'interrupted'],
  ])('%s: it stands there as not sent, and a retry is the same send', async (_name, deliver, why) => {
    await openWindow();
    const first = await send(deliver);
    act(() => { screen.getByText('send').click(); });
    await screen.findByTestId('unsent');
    if (why === 'offline') await waitFor(() => expect(screen.getByTestId('unsent')).toHaveAttribute('data-state', 'failed'));
    first.unmount();
    await openWindow();
    const again = vi.fn(async () => undefined);
    await send(again);
    const row = screen.getByTestId('unsent');
    expect([row.textContent, row.dataset.state, row.dataset.error]).toEqual(['did you get this?', 'failed', why]);
    await act(async () => { row.click(); });
    expect(again).toHaveBeenCalledWith(expect.objectContaining({ text: 'did you get this?', clientKey: 'web-1', mentionedBotIds: ['inbox'] }));
    await waitFor(() => expect(screen.queryByTestId('unsent')).toBeNull());
    expect(localStorage.getItem('gian.im.unsent.v1')).toBeNull();
  });
});
