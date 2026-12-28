// v0.8.5, #190: the Host counts a draft's changes and refuses a write that
// doesn't know of the last one. Two windows of Gian: what is typed in this one
// stays, what was typed in the other is not written over and not lost, and the
// box says so. An older Host is told nothing it doesn't know.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadHostCapabilities } from '../src/api.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { DraftComposer } from '../src/im-composer/DraftComposer.js';
import { NO_PARTS } from '../src/im-composer/model.js';
import { clearScopeMemory, countDrafts, discardDraft, draftsOnHost, loadHostDrafts, readDraft, writeDraft } from '../src/conversations/scope-memory.js';
import { mockFetch } from './setup.js';

/** The Host's drafts as `im.CheckDraft` keeps them: no draft is 0, and the count goes on after one was removed. */
function draftHost({ counts = true, says = counts }: { counts?: boolean; says?: boolean } = {}) {
  const rows = new Map<string, { body: string; revision: number }>();
  let count = 0;
  const writes: Array<Record<string, unknown>> = [];
  const list = () => [...rows].map(([key, { body, revision }]) => {
    const [conversation_id, root_id] = key.split('|');
    return { conversation_id, root_id: root_id || null, body, updated_at: '2026-12-20 09:00:00', ...(counts ? { revision } : {}) };
  });
  let reads = 0;
  const state = { gate: null as Promise<void> | null, hold: null as Promise<void> | null, lose: false };
  const put = (conversation: string, body: string, root = '') => {
    const key = `${conversation}|${root}`;
    count += 1;
    if (body) rows.set(key, { body, revision: count }); else rows.delete(key);
  };
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/capabilities')) return Response.json({ version: 1, features: says ? { agentSwitch: true } : {} });
    if (!url.startsWith('/api/im/drafts')) return new Response('{}', { status: 404 });
    if (init?.method !== 'PUT') {
      reads += 1;
      const now = list();
      if (state.hold) await state.hold;
      return Response.json({ drafts: now });
    }
    const sent = JSON.parse(String(init.body)) as { conversation_id: string; root_id: string | null; body: string; expected_revision?: number };
    writes.push(sent);
    if (!counts && 'expected_revision' in sent) return new Response('{"error":"unknown field"}', { status: 400 });
    if (state.gate) await state.gate;
    const now = rows.get(`${sent.conversation_id}|${sent.root_id ?? ''}`);
    if (counts && sent.expected_revision !== undefined && sent.expected_revision !== (now?.revision ?? 0)) {
      return Response.json({ code: 'DRAFT_CONFLICT', draft: now ? list().find(row => row.revision === now.revision) : null, revision: now?.revision ?? 0 }, { status: 409 });
    }
    put(sent.conversation_id, sent.body, sent.root_id ?? '');
    if (state.lose) { state.lose = false; throw new TypeError('network'); }
    return Response.json({ drafts: list(), ...(counts ? { revision: count } : {}) });
  }) as typeof fetch;
  return { fn, writes, put, state, list, reads: () => reads, bodyOf: (conversation: string) => rows.get(`${conversation}|`)?.body ?? null };
}

const words = (text: string) => ({ text, also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open(host: ReturnType<typeof draftHost>) {
  mockFetch(host.fn);
  await loadHostCapabilities();
  await loadHostDrafts();
  vi.useFakeTimers({ shouldAdvanceTime: true });
}
const box = (deliver = vi.fn(async () => undefined)) => {
  render(
    <LocaleProvider locale="en">
      <DraftComposer scope="build" deliver={deliver} upload={null} placeholder="Message" testId="box" retryTestId="retry" failedLabel="Not sent" sendLabel="Send" retryLabel="Retry" />
    </LocaleProvider>,
  );
  return { deliver, user: userEvent.setup({ advanceTimers: ms => vi.advanceTimersByTime(ms) }) };
};

beforeEach(() => { localStorage.clear(); clearScopeMemory(); });
afterEach(async () => {
  clearScopeMemory();
  vi.useRealTimers();
  mockFetch((async () => Response.json({ version: 1, features: {} })) as typeof fetch);
  await loadHostCapabilities();
});

describe('a draft the Host counts', () => {
  it('says which one it changes: the last it heard of, or none', async () => {
    const host = draftHost();
    host.put('build', 'from before');
    await open(host);
    writeDraft('build', words('from before, and on'));
    writeDraft('other', words('the first words'));
    await after(300);
    writeDraft('build', words('from before, and on and on'));
    await after(300);
    expect(host.writes.map(({ conversation_id, expected_revision }) => [conversation_id, expected_revision])).toEqual([['build', 1], ['other', 0], ['build', 2]]);
    expect(host.bodyOf('build')).toBe('from before, and on and on');
    // Sent or taken out: the Host has none now, and the next one starts from there.
    writeDraft('build', words(''));
    await after(300);
    writeDraft('build', words('new'));
    await after(300);
    expect(host.writes.slice(-2).map(write => write.expected_revision)).toEqual([4, 0]);
    expect(host.bodyOf('build')).toBe('new');
  });

  it('is not in its own way: the next words wait until the Host has the ones before', async () => {
    const host = draftHost();
    await open(host);
    let go!: () => void;
    host.state.gate = new Promise(resolve => { go = resolve; });
    writeDraft('build', words('one'));
    await after(300);
    writeDraft('build', words('one two'));
    await after(300);
    expect(host.writes).toHaveLength(1);
    host.state.gate = null;
    go();
    await after(0);
    expect(host.writes.map(({ body, expected_revision }) => [body, expected_revision])).toEqual([['one', 0], ['one two', 1]]);
    box();
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });

  it('knows its own words again when the answer to them got lost', async () => {
    const host = draftHost();
    await open(host);
    host.state.lose = true;
    writeDraft('build', words('written once'));
    await after(300);
    writeDraft('build', words('other words'));
    await after(300);
    expect(host.bodyOf('build')).toBe('other words');
    box();
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });

  it('writes over the words it began with, though the Host counted them once more', async () => {
    const host = draftHost();
    host.put('build', 'from before');
    await open(host);
    host.put('build', 'from before');
    writeDraft('build', words('all new'));
    await after(300);
    expect(host.writes.map(write => write.expected_revision)).toEqual([1, 2]);
    expect(host.bodyOf('build')).toBe('all new');
    box();
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });
});

describe('a draft that was changed in another window too', () => {
  async function both() {
    const host = draftHost();
    host.put('build', 'started');
    await open(host);
    host.put('build', 'started on the other screen');
    const { user, deliver } = box();
    act(() => writeDraft('build', words('started here')));
    await after(300);
    return { host, user, deliver, note: await screen.findByTestId('box-elsewhere') };
  }

  it('keeps what is typed here, says what the other one is, and writes over nothing', async () => {
    const { host, note } = await both();
    expect(note).toHaveTextContent('You wrote something else here in another window: started on the other screen');
    expect(readDraft('build').text).toBe('started here');
    expect(host.bodyOf('build')).toBe('started on the other screen');
    act(() => writeDraft('build', words('started here and going on')));
    await after(300);
    expect(host.bodyOf('build')).toBe('started on the other screen');
    expect(host.writes).toHaveLength(1);
  });

  it('puts it under the words here, and the Host gets both', async () => {
    const { host, user } = await both();
    await user.click(screen.getByTestId('box-elsewhere-add'));
    expect(readDraft('build').text).toBe('started here\n\nstarted on the other screen');
    await after(300);
    expect(host.bodyOf('build')).toBe('started here\n\nstarted on the other screen');
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });

  it('or throws it away, when you say so', async () => {
    const { host, user } = await both();
    await user.click(screen.getByTestId('box-elsewhere-drop'));
    await after(300);
    expect(host.bodyOf('build')).toBe('started here');
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });

  it('is still there after what was typed here is sent, or thrown away in the list of drafts', async () => {
    const { host } = await both();
    act(() => discardDraft('build', null));
    await after(300);
    expect(screen.getByTestId('box-elsewhere')).toHaveTextContent('started on the other screen');
    expect(host.bodyOf('build')).toBe('started on the other screen');
  });

  it('is joined to the words here when the app opens again before you have said anything', async () => {
    const { host } = await both();
    await act(async () => { await loadHostDrafts(); });
    expect(readDraft('build').text.split('\n\n').sort()).toEqual(['started here', 'started on the other screen']);
    await after(300);
    expect(host.bodyOf('build')).toBe(readDraft('build').text);
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });

  it.each([['has it all already', 'started', 'started here'], ['was sent or emptied there', '', 'started here']])('asks nothing when this one %s', async (_what, theirs, mine) => {
    const host = draftHost();
    host.put('build', 'started long ago');
    await open(host);
    host.put('build', theirs);
    box();
    writeDraft('build', words(mine));
    await after(300);
    await waitFor(() => expect(host.bodyOf('build')).toBe(mine));
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });
});

describe('a draft that another window changes while this one is open', () => {
  /** The other window's words, and the Host's message about them to every window. */
  const elsewhere = async (host: ReturnType<typeof draftHost>, body: string, conversation = 'build') => {
    host.put(conversation, body);
    draftsOnHost(host.list());
    await after(0);
  };
  const typed = () => screen.getByRole('textbox').textContent;

  it.each([['counts them', true], ['does not count them', false]])('comes here, and goes from here when it was sent there: a Host that %s', async (_which, counts) => {
    const host = draftHost({ counts });
    await open(host);
    box();
    await elsewhere(host, 'on the big screen');
    expect(typed()).toBe('on the big screen');
    await elsewhere(host, 'on the big screen, and on');
    expect(typed()).toBe('on the big screen, and on');
    // Going on here is no conflict: this window knows the last count.
    act(() => writeDraft('build', words('on the big screen, and on here')));
    await after(300);
    expect(host.bodyOf('build')).toBe('on the big screen, and on here');
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
    await elsewhere(host, '');
    expect(typed()).toBe('');
    expect(host.writes).toHaveLength(1);
  });

  it('changes nothing in the box somebody is writing in, until they leave it', async () => {
    const host = draftHost();
    host.put('build', 'started');
    await open(host);
    box();
    const field = screen.getByRole('textbox');
    act(() => field.focus());
    fireEvent.keyDown(field, { key: 'ArrowLeft' });
    await elsewhere(host, 'started there');
    expect(typed()).toBe('started');
    act(() => field.blur());
    await after(0);
    expect(typed()).toBe('started there');
  });

  it('asks as before when they write on: nothing is written over, and nothing is lost', async () => {
    const host = draftHost();
    host.put('build', 'started');
    await open(host);
    box();
    act(() => screen.getByRole('textbox').focus());
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowLeft' });
    await elsewhere(host, 'started there');
    act(() => writeDraft('build', words('started here')));
    await after(300);
    expect(typed()).toBe('started here');
    expect(screen.getByTestId('box-elsewhere')).toHaveTextContent('started there');
    expect(host.bodyOf('build')).toBe('started there');
  });

  // The Go Host's IM V2 says nothing when a draft changes.
  it('is there when the window comes back to the front, also from a Host that sends no message about it', async () => {
    const host = draftHost();
    await open(host);
    box();
    const field = screen.getByRole('textbox');
    act(() => field.focus());
    host.put('build', 'from the other window');
    await after(1000);
    expect(typed()).toBe('');
    fireEvent.focus(window);
    await after(0);
    expect(typed()).toBe('from the other window');
    // Somebody who writes on at once has it their way: nothing changes under their hands.
    fireEvent.keyDown(field, { key: 'ArrowLeft' });
    host.put('build', 'and later still');
    fireEvent.focus(window);
    await after(0);
    expect(typed()).toBe('from the other window');
    act(() => field.blur());
    await after(0);
    expect(typed()).toBe('and later still');
  });

  it('is there at once when another window of this browser has told the Host, and goes with it', async () => {
    const host = draftHost();
    await open(host);
    box();
    const copy = (newValue: string | null) => fireEvent(window, new StorageEvent('storage', { key: 'gian.im.draft.v1.build', newValue }));
    host.put('build', 'from the other window');
    const before = host.reads();
    // Not told yet, and what is no draft: nothing to look for.
    copy(JSON.stringify({ text: 'from the other', synced: false }));
    fireEvent(window, new StorageEvent('storage', { key: 'gian.theme', newValue: null }));
    fireEvent(window, new StorageEvent('storage', { key: null, newValue: null }));
    await after(0);
    expect([typed(), host.reads()]).toEqual(['', before]);
    copy(JSON.stringify({ text: 'from the other window', synced: true }));
    await after(0);
    expect([typed(), countDrafts()]).toEqual(['from the other window', 1]);
    host.put('build', '');
    copy(null);
    await after(0);
    expect([typed(), countDrafts()]).toEqual(['', 0]);
  });

  it('leaves alone what was typed here and is not on the Host yet, however late the answer comes', async () => {
    const host = draftHost();
    await open(host);
    box();
    let go!: () => void;
    host.state.hold = new Promise(resolve => { go = resolve; });
    await elsewhere(host, 'from there');
    act(() => writeDraft('build', words('typed meanwhile')));
    host.state.hold = null;
    go();
    await after(0);
    expect(typed()).toBe('typed meanwhile');
    await after(300);
    expect(screen.getByTestId('box-elsewhere')).toHaveTextContent('from there');
  });

  it('keeps the pictures that are here when the words were sent there', async () => {
    const host = draftHost();
    await open(host);
    const picture = { id: 'p1', name: 'plan.png', path: '/tmp/plan.png', source: 'paste' as const, state: 'done' as const, mime: 'image/png', size: 3 };
    writeDraft('build', { ...words('look'), parts: { ...NO_PARTS, uploads: [picture as never] } });
    await after(300);
    await elsewhere(host, '');
    expect(readDraft('build').text).toBe('');
    expect(readDraft('build').parts.uploads).toEqual([picture]);
  });

  it('is not read again for what this window wrote itself', async () => {
    const host = draftHost();
    await open(host);
    const before = host.reads();
    writeDraft('build', words('mine'));
    draftsOnHost(host.list());
    await after(300);
    draftsOnHost(host.list());
    await after(0);
    expect(host.reads()).toBe(before);
  });
});

describe('an older Host', () => {
  it('is told the words only, and the last ones win as before', async () => {
    const host = draftHost({ counts: false });
    host.put('build', 'started');
    await open(host);
    host.put('build', 'started on the other screen');
    box();
    act(() => writeDraft('build', words('started here')));
    await after(300);
    expect(host.writes).toEqual([{ conversation_id: 'build', root_id: null, body: 'started here' }]);
    expect(host.bodyOf('build')).toBe('started here');
    expect(screen.queryByTestId('box-elsewhere')).toBeNull();
  });
});
