// v0.8.8: what all windows of Gian share and each keeps in memory. A change in
// one shows in the others, and none writes its older copy over it.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFormatting, useFormatting } from '../src/components/composer/write-tools.js';
import { rememberEmoji, useEmojiPrefs } from '../src/components/composer/emoji.js';
import { oldKey, tell, toldOf, useTold } from '../src/connectors8/agent-permissions.js';
import { hostImExtras } from '../src/conversations/host-im-extras.js';
import { setGettingStartedHidden, useGettingStartedHidden } from '../src/getting-started/state.js';
import { __resetBotLooksForTest, storeBotLook, useBotLook } from '../src/identity/looks.js';
import { RECENT_KEY, updateRecent, useRecent, type RecentPlace } from '../src/nav/recent-places.js';
import { onStored, THIS_PAGE, whenGone } from '../src/other-pages.js';
import { resetV08Prefs, updateV08Prefs, useV08Prefs } from '../src/settings/prefs-adapter.js';
import { browserLocks, writtenElsewhere } from './other-window.js';

const kept = (key: string) => JSON.parse(localStorage.getItem(key) ?? 'null') as Record<string, unknown>;
beforeEach(() => { localStorage.clear(); resetV08Prefs(); __resetBotLooksForTest(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('a page and the others', () => {
  it('hears of its keys, and of a storage that was emptied, until it stops', () => {
    const heard: Array<string | null> = [];
    const stop = onStored(key => key.startsWith('mine.'), key => heard.push(key));
    writtenElsewhere('mine.a', 'x');
    writtenElsewhere('other', 'x');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })); });
    stop();
    writtenElsewhere('mine.b', 'x');
    expect(heard).toEqual(['mine.a', null]);
  });

  it('is told when another one is gone, and not when it doesn\'t ask any more', async () => {
    const locks = browserLocks();
    try {
      for (const page of ['p1', 'p2']) void navigator.locks.request(`gian.page:${page}`, () => new Promise(() => {}));
      const gone: string[] = [];
      whenGone('p1', () => gone.push('p1'));
      whenGone('p2', () => gone.push('p2'))();
      whenGone('never-there', () => gone.push('never-there'));
      await new Promise(go => setTimeout(go, 0));
      expect(gone).toEqual(['never-there']);
      locks.close('p1');
      locks.close('p2');
      await new Promise(go => setTimeout(go, 0));
      expect(gone).toEqual(['never-there', 'p1']);
    } finally { locks.remove(); }
    // A browser without locks: nobody waits for ever.
    const then = vi.fn();
    whenGone('p1', then);
    expect(then).toHaveBeenCalledTimes(1);
    expect(THIS_PAGE).toMatch(/^[\w-]{8,}$/);
  });
});

describe('what the windows share', () => {
  it('settings of this browser: the other window\'s change stays when something else is changed here', () => {
    const { result } = renderHook(() => useV08Prefs());
    writtenElsewhere('gian.v08.prefs', { ...result.current, startView: 'im', owner: { name: 'Robin', avatar: { kind: 'letter', color: 'teal' } } });
    expect([result.current.startView, result.current.owner.name]).toEqual(['im', 'Robin']);
    act(() => updateV08Prefs(prefs => ({ ...prefs, pinnedFolders: ['/work'] })));
    expect(kept('gian.v08.prefs')).toMatchObject({ startView: 'im', owner: { name: 'Robin' }, pinnedFolders: ['/work'] });
  });

  it('the avatars of the bots', () => {
    const { result } = renderHook(() => useBotLook({ id: 'b1' }));
    writtenElsewhere('gian.v08.botLooks', { b1: { kind: 'letter', color: 'rose' } });
    expect(result.current).toEqual({ kind: 'letter', color: 'rose' });
    act(() => storeBotLook('b2', { kind: 'letter', color: 'moss' }));
    expect(Object.keys(kept('gian.v08.botLooks'))).toEqual(['b1', 'b2']);
  });

  it('the list of recent places', () => {
    const place = (sessionId: string, at: number): RecentPlace => ({ target: { place: { kind: 'session', sessionId } as never }, name: sessionId, context: '', at });
    const { result } = renderHook(() => useRecent());
    act(() => updateRecent(() => [place('here', 1)]));
    writtenElsewhere(RECENT_KEY, [place('there', 2), place('here', 1)]);
    expect(result.current.map(row => row.name)).toEqual(['there', 'here']);
    act(() => updateRecent(list => [place('next', 3), ...list]));
    expect((kept(RECENT_KEY) as unknown as RecentPlace[]).map(row => row.name)).toEqual(['next', 'there', 'here']);
  });

  it('the formatting row, the emoji used last and the guide', () => {
    act(() => setFormatting(false));
    const { result } = renderHook(() => ({ row: useFormatting(), emoji: useEmojiPrefs(), guide: useGettingStartedHidden() }));
    writtenElsewhere('gian.composer.formatting.v1', 'shown');
    writtenElsewhere('gian.emoji.used.v1', ['🦊']);
    writtenElsewhere('gian.emoji.tone.v1', '3');
    writtenElsewhere('gian.gettingStarted.hidden', '1');
    expect(result.current).toMatchObject({ row: true, emoji: { used: ['🦊'], tone: 3 }, guide: true });
    act(() => { rememberEmoji('🐢'); setGettingStartedHidden(false); });
    expect(kept('gian.emoji.used.v1')).toEqual(['🐢', '🦊']);
    expect(result.current.guide).toBe(false);
  });

  it('the notes somebody has put away', () => {
    const old = { bot: { id: 'b1', agentId: 'a1' }, server: 's1', name: 'Search' } as never;
    renderHook(() => useTold());
    act(() => tell([old], 'told'));
    writtenElsewhere('gian.connectors.bot-switches.v1', { [oldKey(old)]: 'done' });
    expect(toldOf(old)).toBe('done');
  });

  it('the originals of messages that were sent translated', async () => {
    const key = 'gian.im.originals:c1';
    const one = (entryId: string) => ({ entryId, original: `was ${entryId}`, from: 'de', to: 'en' });
    await hostImExtras.recordOriginal('c1', one('m1'));
    writtenElsewhere(key, [one('m1'), one('m2')]);
    await hostImExtras.recordOriginal('c1', one('m3'));
    expect((await hostImExtras.originals('c1')).map(item => item.entryId)).toEqual(['m1', 'm2', 'm3']);
    expect((kept(key) as unknown as Array<{ entryId: string }>).map(item => item.entryId)).toEqual(['m1', 'm2', 'm3']);
  });
});
