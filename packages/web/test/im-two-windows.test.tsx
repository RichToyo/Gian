// v0.8.8: several windows of Gian have one draft for each conversation and one
// outbox. Each window here is its own copy of the modules, over one storage
// that tells every window but the writer, and one Host that counts drafts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_PARTS, type ImParts } from '../src/im-composer/model.js';
import type { ScopeSend } from '../src/conversations/scope-memory.js';
import { browserLocks, windowsOver } from './other-window.js';

interface Row { conversation_id: string; root_id: null; body: string; revision: number; updated_at: string }
const host = { rows: new Map<string, Row>(), count: 0, puts: [] as string[], conflicts: 0, slow: 0 };
class Refused extends Error { status = 409; constructor(readonly answer: unknown) { super('conflict'); } }
const answer = async (path: string, method?: string, body?: { conversation_id: string; body: string; expected_revision?: number }): Promise<unknown> => {
  if (path !== 'drafts') return {};
  const list = () => [...host.rows.values()].map(row => ({ ...row }));
  if (method !== 'PUT') { const now = list(); await new Promise(go => setTimeout(go, host.slow)); return { drafts: now }; }
  await new Promise(go => setTimeout(go, host.slow));
  const now = host.rows.get(body!.conversation_id);
  if (body!.expected_revision !== undefined && body!.expected_revision !== (now?.revision ?? 0)) { host.conflicts += 1; throw new Refused({ draft: now ?? null, revision: now?.revision ?? 0 }); }
  host.puts.push(body!.body);
  host.count += 1;
  if (body!.body) host.rows.set(body!.conversation_id, { conversation_id: body!.conversation_id, root_id: null, body: body!.body, revision: host.count, updated_at: new Date().toISOString() }); else host.rows.delete(body!.conversation_id);
  return { drafts: list(), revision: host.count };
};
vi.mock('../src/api.js', async original => ({
  ...await original<typeof import('../src/api.js')>(), ImRequestError: Refused, peekHostCapabilities: () => ({ features: { agentSwitch: true } }),
  imRequest: (...args: Parameters<typeof answer>) => answer(...args),
}));

const load = async () => ({ ...await import('../src/conversations/scope-memory.js'), ...await import('../src/im-composer/outbox.js'), page: (await import('../src/other-pages.js')).THIS_PAGE });
type Window = Awaited<ReturnType<ReturnType<typeof windowsOver>['open']>> & { modules: Awaited<ReturnType<typeof load>>; do: <Value>(work: (modules: Awaited<ReturnType<typeof load>>) => Value) => Value };
let all: ReturnType<typeof windowsOver>;
const opened: Window[] = [];
const open = async (): Promise<Window> => { const one = await all.open(load) as Window; opened.push(one); await one.modules.hostDraftsReady; return one; };
const wait = (ms = 20) => new Promise<void>(go => { setTimeout(go, ms); });
/** Long enough that the Host was told, and everybody has heard. */
const quiet = () => wait(420);
const words = (text: string, more: Partial<{ parts: ImParts; also: boolean; key: string | null }> = {}) => ({ text, also: false, parts: NO_PARTS, key: null, mentionedBotIds: [], ...more });
const type = (at: Window, text: string) => at.do(it => it.writeDraft('build', { ...it.readDraft('build'), text, key: null }));
const shown = (at: Window) => at.modules.readDraft('build').text;
const stored = () => (JSON.parse(localStorage.getItem('gian.im.draft.v1.build') ?? 'null') as { text: string } | null)?.text ?? null;

beforeEach(() => { localStorage.clear(); host.rows.clear(); host.puts = []; host.count = host.conflicts = host.slow = 0; all = windowsOver(); });
afterEach(() => { for (const one of opened.splice(0)) one.modules.clearScopeMemory(); all.done(); vi.resetModules(); });

describe('a draft of a conversation in two windows', () => {
  it('is in the other one at once, with its files, "Also send" and whom it is for, and the Host hears it from one', async () => {
    const [a, b] = [await open(), await open()];
    const parts: ImParts = { uploads: [], pastes: [{ type: 'pastedText', id: 'p1', text: 'a long paste', lineCount: 1, byteSize: 12 }], paths: [{ type: 'file', id: 'f1', path: '/r/a.ts', name: 'a.ts' }] };
    a.do(it => it.writeDraft('build', { ...words('for you', { parts, also: true }), mentionedBotIds: ['inbox'] }));
    await wait(5);
    expect(b.modules.readDraft('build')).toMatchObject({ text: 'for you', also: true, mentionedBotIds: ['inbox'], parts });
    expect(b.modules.countDrafts()).toBe(1);
    await quiet();
    expect([host.puts, host.conflicts]).toEqual([['for you'], 0]);
  });

  it('goes on in the other one without a conflict, however soon, and the Host has the last words', async () => {
    const [a, b] = [await open(), await open()];
    type(a, 'one');
    await wait(5);
    type(b, 'one two');
    await wait(5);
    type(a, 'two');
    await quiet();
    type(b, 'three');
    await wait(5);
    type(a, 'not three');
    await quiet();
    expect([shown(a), shown(b), stored(), host.rows.get('build')?.body]).toEqual(['not three', 'not three', 'not three', 'not three']);
    expect(host.conflicts).toBe(0);
  });

  it('is gone in both once it was sent in one, also while the Host is still told of the words', async () => {
    host.slow = 30;
    const [a, b] = [await open(), await open()];
    type(a, 'hello');
    await wait(310);
    // The Host is being told "hello" right now.
    type(a, '');
    await wait(5);
    b.focus();
    for (let step = 0; step < 12; step += 1) { await wait(40); expect([shown(a), shown(b)]).toEqual(['', '']); }
    expect([stored(), host.rows.has('build')]).toEqual([null, false]);
  });

  it('counts as told only once the Host has the last words, not those one window sent before', async () => {
    host.slow = 60;
    const [a, b] = [await open(), await open()];
    const told = () => (JSON.parse(localStorage.getItem('gian.im.draft.v1.build')!) as { synced: boolean }).synced;
    type(a, 'one');
    await wait(320);
    // "one" is on its way to the Host, and is answered after this.
    type(b, 'one two');
    await wait(120);
    expect([host.puts, stored(), told()]).toEqual([['one'], 'one two', false]);
    await quiet();
    expect([host.rows.get('build')?.body, told()]).toEqual(['one two', true]);
  });

  it('is not undone by the older words the Host still has when the other window comes to the front', async () => {
    const [a, b] = [await open(), await open()];
    type(a, 'first');
    await quiet();
    type(a, 'first and more');
    await wait(5);
    b.focus();
    await wait(60);
    expect([shown(a), shown(b)]).toEqual(['first and more', 'first and more']);
    await quiet();
    expect([shown(b), host.rows.get('build')?.body]).toEqual(['first and more', 'first and more']);
  });

  it('is not written over by a window that has not heard of it yet', async () => {
    const [a, b] = [await open(), await open()];
    type(a, 'first');
    await quiet();
    // From another place, and at the same moment somebody writes on here.
    host.count += 1;
    host.rows.set('build', { ...host.rows.get('build')!, body: 'from the phone', revision: host.count });
    all.lag = 60;
    b.focus();
    type(a, 'first and more');
    await wait(30);
    expect([stored(), shown(b)]).toEqual(['first and more', 'first']);
    await wait(60);
    expect(shown(b)).toBe('first and more');
  });

  it('loses no word however fast somebody goes from one to the other', async () => {
    // The same numbers every time: what fails once fails again.
    let seed = 20261230;
    const some = (most: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * most); };
    const both = [await open(), await open()];
    let text = '';
    for (let turn = 0; turn < 24; turn += 1) {
      const at = both[turn % 2]!;
      host.slow = some(25);
      all.lag = some(12);
      at.focus();
      for (let letters = 1 + some(4); letters > 0; letters -= 1) {
        // Like somebody at the keyboard: they add to what they see.
        expect(shown(at)).toBe(text);
        text += String.fromCharCode(97 + some(26));
        type(at, text);
        await wait(some(20));
      }
      // Nobody gets to the other window in less.
      await wait(some(6) === 0 ? 330 : 25);
    }
    await quiet();
    expect([shown(both[0]!), shown(both[1]!), stored(), host.rows.get('build')?.body, host.conflicts > 0 ? 'some' : 'none']).toEqual([text, text, text, text, expect.any(String)]);
    expect(both.map(at => at.modules.countDrafts())).toEqual([1, 1]);
  });

  it('is there in a window that opens while somebody writes in another one', async () => {
    const a = await open();
    type(a, 'half a');
    await quiet();
    host.slow = 60;
    const opening = open();
    await wait(30);
    type(a, 'half a sentence');
    const b = await opening;
    await quiet();
    expect([shown(a), shown(b), stored(), host.rows.get('build')?.body]).toEqual(Array(4).fill('half a sentence'));
  });

  it('that was refused goes again with the same key, also from the other window', async () => {
    const [a, b] = [await open(), await open()];
    a.do(it => it.writeDraft('build', words('did it arrive?', { key: 'web-1' })));
    await wait(5);
    expect(b.modules.readDraft('build').key).toBe('web-1');
  });

  it('keeps a file that is on its way in one: it is so in the other, and has failed there if that window goes', async () => {
    const locks = browserLocks();
    try {
      const [a, b] = [await open(), await open()];
      await wait();
      const upload = { id: 'u1', kind: 'file' as const, source: 'pick' as const, name: 'log.txt', mime: 'text/plain', size: 4, previewUrl: null, state: 'uploading' as const, path: null, error: null };
      const state = (at: Window) => at.modules.readDraft('build').parts.uploads.map(item => [item.state, item.path, item.error]);
      a.do(it => it.writeDraft('build', words('see', { parts: { ...NO_PARTS, uploads: [upload] } })));
      await wait();
      expect(state(b)).toEqual([['uploading', null, null]]);
      // The other one writes on meanwhile; the file arrives.
      type(b, 'see this');
      await wait();
      a.do(it => { const now = it.readDraft('build'); it.writeDraft('build', { ...now, parts: { ...now.parts, uploads: now.parts.uploads.map(item => ({ ...item, state: 'ready' as const, path: '/store/log.txt' })) } }); });
      await wait();
      expect([shown(a), shown(b), state(a), state(b)]).toEqual(['see this', 'see this', [['ready', '/store/log.txt', null]], [['ready', '/store/log.txt', null]]]);
      a.do(it => it.writeDraft('build', words('and', { parts: { ...NO_PARTS, uploads: [{ ...upload, id: 'u2' }] } })));
      await wait();
      expect(state(b)).toEqual([['uploading', null, null]]);
      a.close();
      locks.close(a.modules.page);
      await wait();
      expect(state(b)).toEqual([['failed', null, 'interrupted']]);
    } finally { locks.remove(); }
  });
});

describe('a message that did not arrive, in two windows', () => {
  const send = (text: string, clientKey: string): ScopeSend => ({ text, also: false, clientKey, parts: NO_PARTS, mentionedBotIds: [] });
  const rows = (at: Window) => at.modules.outboxItems('build').map(item => [item.send.text, item.state, item.error]);
  async function deliver(at: Window, input: ScopeSend, how: () => Promise<unknown>) {
    const { renderHook } = await import('@testing-library/react');
    const { result } = at.do(it => renderHook(() => it.useImOutbox('build', how, true)));
    return { sent: at.do(() => result.current.deliver(input)), outbox: result };
  }

  it('shows in both, and is gone from both once it is sent again in one, with the same key', async () => {
    const [a, b] = [await open(), await open()];
    await (await deliver(a, send('are you there?', 'k1'), () => Promise.reject(new Error('offline')))).sent;
    await wait();
    expect([rows(a), rows(b)]).toEqual([[['are you there?', 'failed', 'offline']], [['are you there?', 'failed', 'offline']]]);
    const again = vi.fn(async (_input: ScopeSend) => undefined);
    const there = await deliver(b, send('another', 'k2'), again as unknown as () => Promise<unknown>);
    await there.sent;
    await b.do(() => there.outbox.current.retry('k1'));
    await wait();
    expect(again.mock.calls.map(([input]) => input.clientKey)).toEqual(['k2', 'k1']);
    expect([rows(a), rows(b)]).toEqual([[], []]);
    expect(Object.keys(localStorage).filter(key => key.startsWith('gian.im.unsent'))).toEqual([]);
  });

  it('is nowhere else while it is on its way, and has failed once its window is gone', async () => {
    const locks = browserLocks();
    try {
      const [a, b] = [await open(), await open()];
      await wait();
      await deliver(a, send('on its way', 'k1'), () => new Promise(() => {}));
      await wait();
      expect([rows(a), rows(b)]).toEqual([[['on its way', 'sending', null]], []]);
      // A window that opens now sees none either.
      const c = await open();
      await wait();
      expect(rows(c)).toEqual([]);
      a.close();
      locks.close(a.modules.page);
      await wait();
      expect([rows(b), rows(c)]).toEqual(Array(2).fill([['on its way', 'failed', 'interrupted']]));
    } finally { locks.remove(); }
  });

  it('sent again in both at the same moment is on its way in both, under one key', async () => {
    const [a, b] = [await open(), await open()];
    const arrive: Array<() => void> = [], keys: string[] = [];
    const slowly = (input?: ScopeSend) => { keys.push(input?.clientKey ?? ''); return new Promise<void>(go => { arrive.push(go); }); };
    const first = vi.fn(slowly).mockRejectedValueOnce(new Error('offline'));
    const one = await deliver(a, send('twice?', 'k1'), first);
    await one.sent;
    const two = await deliver(b, send('else', 'k2'), vi.fn(slowly).mockResolvedValueOnce(undefined));
    await two.sent;
    await wait();
    all.lag = 10;
    a.do(() => { void one.outbox.current.retry('k1'); });
    b.do(() => { void two.outbox.current.retry('k1'); });
    await wait(40);
    expect([rows(a), rows(b), keys]).toEqual([[['twice?', 'sending', null]], [['twice?', 'sending', null]], ['k1', 'k1']]);
    for (const go of arrive) go();
    await wait(40);
    expect([rows(a), rows(b)]).toEqual([[], []]);
  });

  it('stays when one failed in each window at the same moment, also for the older version', async () => {
    const [a, b] = [await open(), await open()];
    const [one, two] = await Promise.all([deliver(a, send('from a', 'k1'), () => wait(10).then(() => { throw new Error('offline'); })), deliver(b, send('from b', 'k2'), () => wait(10).then(() => { throw new Error('offline'); }))]);
    await Promise.all([one.sent, two.sent]);
    await wait();
    for (const at of [a, b, await open()]) expect(rows(at).map(([text]) => text).sort()).toEqual(['from a', 'from b']);
    expect((JSON.parse(localStorage.getItem('gian.im.unsent.v1') ?? '[]') as Array<{ send: ScopeSend }>).map(item => item.send.text).sort()).toEqual(['from a', 'from b']);
    a.do(it => it.takeOutboxItem('build', 'k1'));
    await wait();
    expect(rows(b).map(([text]) => text)).toEqual(['from b']);
  });

  it('comes over from the older version, which kept one list', async () => {
    localStorage.setItem('gian.im.unsent.v1', JSON.stringify([
      { id: 'outbox-1', scope: 'build', send: send('did not arrive', 'k1'), state: 'failed', error: 'offline', at: 1 },
      { id: 'outbox-2', scope: 'build', send: send('was on its way', 'k2'), state: 'sending', error: null, at: 2 },
    ]));
    const a = await open();
    expect(rows(a)).toEqual([['did not arrive', 'failed', 'offline'], ['was on its way', 'failed', 'interrupted']]);
    a.do(it => it.takeOutboxItem('build', 'k1'));
    expect(rows(await open())).toEqual([['was on its way', 'failed', 'interrupted']]);
  });
});
