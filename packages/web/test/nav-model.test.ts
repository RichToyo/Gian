// Back and Forward over every kind of place (v0.8.4): the pure rules.
import { describe, expect, it } from 'vitest';
import { NAV_LIMIT, arrive, bringVisits, clearNav, depart, initialNav, lead, nextEntry, openedByItself, originEntry, placeKey, tabOf, visitsOf, type NavLocation, type NavPlace, type NavState } from '../src/nav/nav-model.js';
import type { PreviewRef } from '../src/panels8/preview-model.js';
import type { ViewId } from '../src/workbench/views.js';

const FILE: PreviewRef = { kind: 'file', workingTreeId: 'tree', path: 'src/cart.ts' };
const at = (place: NavPlace, file: PreviewRef | null = null): NavLocation => ({ place, file });

const EMPTY = at({ kind: 'empty', view: 'im' });
/** One of every kind of place, in an order a day could have. */
const PLACES: Record<string, NavLocation> = {
  channel: at({ kind: 'conversation', channelId: 'build', rootId: null }),
  thread: at({ kind: 'conversation', channelId: 'build', rootId: 'm1' }),
  dm: at({ kind: 'conversation', channelId: 'dm-ada', rootId: null }),
  threads: at({ kind: 'im', view: 'threads' }),
  later: at({ kind: 'im', view: 'later' }),
  drafts: at({ kind: 'im', view: 'drafts' }),
  bot: at({ kind: 'bot', botId: 'ada', workerId: null }),
  worker: at({ kind: 'bot', botId: 'ada', workerId: 'w1' }),
  session: at({ kind: 'session', sessionId: 's1' }),
  file: at({ kind: 'session', sessionId: 's1' }, FILE),
  settings: at({ kind: 'settings', section: 'appearance' }),
  agents: at({ kind: 'settings', section: 'agents' }),
  automations: at({ kind: 'page', ref: { kind: 'automations' } }),
  schedule: at({ kind: 'page', ref: { kind: 'automations', scheduleId: 'daily' } }),
  connectors: at({ kind: 'page', ref: { kind: 'connectors' } }),
  memory: at({ kind: 'page', ref: { kind: 'memory', botId: 'ada', path: 'MEMORY.md' } }),
};
const DAY = Object.values(PLACES);

/** The app and its owner: every `visit` is one gesture. */
function app(gone: () => string[] = () => ['empty:im']) {
  const exists = (location: NavLocation) => !gone().includes(placeKey(location.place));
  let state: NavState = initialNav();
  let gesture = 0;
  const api = {
    get state() { return state; },
    exists,
    /** The place changed, with (visit) or without (drift) the owner doing something. */
    visit: (...places: NavLocation[]) => { for (const place of places) { gesture += 1; state = arrive(state, place, { gesture, exists }); } return api; },
    drift: (place: NavLocation) => { state = arrive(state, place, { gesture, exists }); return api; },
    /** Clicks Back or Forward; the target is not on screen yet. */
    leave: (delta: -1 | 1) => {
      const index = nextEntry(state, delta, exists);
      if (index === null) return null;
      gesture += 1;
      state = depart(state, index, gesture);
      return state.entries[index]!;
    },
    /** Back or Forward, and the target opens. */
    go: (delta: -1 | 1) => { const target = api.leave(delta); if (target) api.drift(target); return target; },
    can: () => [nextEntry(state, -1, exists) !== null, nextEntry(state, 1, exists) !== null],
  };
  return api;
}

describe('every kind of place', () => {
  it('comes back in order, there and back again, and never records a restore', () => {
    const nav = app().visit(...DAY);
    expect(nav.can()).toEqual([true, false]);
    const entries = nav.state.entries;
    const back: NavLocation[] = [];
    for (let target = nav.go(-1); target; target = nav.go(-1)) back.push(target);
    expect(back).toEqual([...DAY].reverse().slice(1));
    expect(nav.can()).toEqual([false, true]);
    const forward: NavLocation[] = [];
    for (let target = nav.go(1); target; target = nav.go(1)) forward.push(target);
    expect(forward).toEqual(DAY.slice(1));
    expect(nav.can()).toEqual([true, false]);
    expect(nav.state.entries).toEqual(entries);
  });

  it.each(Object.entries(PLACES))('%s: visited twice in a row is one visit, and Back returns to it', (_name, place) => {
    const other = at({ kind: 'session', sessionId: 'other' });
    const nav = app().visit(other, place, { ...place });
    expect(nav.state.entries).toHaveLength(2);
    nav.visit(at({ kind: 'conversation', channelId: 'elsewhere', rootId: null }));
    expect(nav.go(-1)).toEqual(place);
    expect(nav.go(-1)).toEqual(other);
  });
});

describe('what counts as a visit', () => {
  const { channel, thread, dm, session, file, bot, worker, settings, later } = PLACES as Record<string, NavLocation>;

  it.each<[string, (nav: ReturnType<typeof app>) => unknown, NavLocation[], number]>([
    ['a new place cuts the forward branch', nav => { nav.visit(channel, dm, session); nav.go(-1); nav.go(-1); nav.visit(later); }, [channel, later], 1],
    ['a tab restored at start-up is where it begins, however late it settles', nav => { nav.drift(EMPTY).drift(bot).drift(session); }, [session], 0],
    ['a place that settles in two steps is one visit', nav => { nav.visit(channel, session).drift(file); }, [channel, file], 1],
    ['a change while nobody does anything is none', nav => { nav.visit(channel, session).drift(dm); }, [channel, dm], 1],
    ['closing the thread goes back out of it', nav => { nav.visit(dm, channel, thread, channel); }, [dm, channel, thread], 1],
    ['closing the Worker goes back out of it', nav => { nav.visit(dm, bot, worker, bot); }, [dm, bot, worker], 1],
    ['closing the file goes back out of it', nav => { nav.visit(dm, session, file, session); }, [dm, session, file], 1],
    ['closing a thread it came straight into leaves the channel, once', nav => { nav.visit(dm, thread, channel); }, [dm, channel], 1],
    ['another thread is a visit', nav => { nav.visit(thread, at({ kind: 'conversation', channelId: 'build', rootId: 'm2' })); }, [thread, at({ kind: 'conversation', channelId: 'build', rootId: 'm2' })], 1],
    ['Settings is a visit, page by page', nav => { nav.visit(session, settings, PLACES.agents!); }, [session, settings, PLACES.agents!], 2],
  ])('%s', (_name, act, entries, index) => {
    const nav = app();
    act(nav);
    expect(nav.state.entries).toEqual(entries);
    expect(nav.state.index).toBe(index);
  });

  it('a deleted place is replaced by what shows instead, also right after a click', () => {
    const gone: string[] = [];
    const nav = app(() => gone).visit(channel, session);
    gone.push('session:s1');
    nav.visit(dm);
    expect(nav.state.entries).toEqual([channel, dm]);
  });

  it('keeps the last fifty', () => {
    const nav = app();
    for (let i = 0; i < NAV_LIMIT + 10; i++) nav.visit(at({ kind: 'session', sessionId: `s${i}` }));
    expect(nav.state.entries).toHaveLength(NAV_LIMIT);
    expect(placeKey(nav.state.entries[0]!.place)).toBe('session:s10');
    let steps = 0;
    while (nav.go(-1)) steps += 1;
    expect(steps).toBe(NAV_LIMIT - 1);
  });
});

describe('a restore on its way', () => {
  const { channel, dm, session, file, later, bot } = PLACES as Record<string, NavLocation>;

  it('records nothing that shows before its target does', () => {
    const nav = app().visit(channel, dm, session);
    const before = nav.state.entries;
    nav.leave(-1);
    // The tab closes, another one comes forward, the target loads.
    nav.drift(EMPTY).drift(bot).drift(dm);
    expect(nav.state.entries).toEqual(before);
    expect([nav.state.index, nav.state.pending]).toEqual([1, null]);
  });

  it('a second click counts from the target, not from what is still on screen', () => {
    const nav = app().visit(channel, dm, session, later);
    expect(nav.leave(-1)).toEqual(session);
    expect(nav.leave(-1)).toEqual(dm);
    nav.drift(session).drift(dm); // the first one still flashes by
    expect([nav.state.index, nav.can()]).toEqual([1, [true, true]]);
    expect(nav.leave(-1)).toEqual(channel);
    expect(nav.leave(1)).toEqual(dm);
    nav.drift(dm);
    expect(nav.state.entries).toEqual([channel, dm, session, later]);
  });

  it('goes where the owner goes instead', () => {
    const nav = app().visit(channel, dm, session);
    nav.leave(-1);
    nav.visit(bot);
    expect(nav.state.entries).toEqual([channel, dm, session, bot]);
    expect(nav.can()).toEqual([true, false]);
  });

  it('arrives with the file beside it, and keeps what changed there', () => {
    const nav = app().visit(session, file, channel);
    nav.leave(-1);
    nav.drift({ ...file, file: null }).drift(file);
    expect(nav.state.pending).toBeNull();
    expect(nav.state.entries[1]).toEqual(file);
  });
});

describe('places that are gone', () => {
  const { channel, dm, session, later } = PLACES as Record<string, NavLocation>;

  it('are skipped both ways, and the buttons know', () => {
    const gone: string[] = [];
    const nav = app(() => gone).visit(channel, dm, session, later);
    gone.push('conversation:dm-ada', 'session:s1');
    expect(nav.go(-1)).toEqual(channel);
    expect(nav.can()).toEqual([false, true]);
    expect(nav.go(1)).toEqual(later);
    gone.push('conversation:build');
    expect(nav.can()).toEqual([false, false]);
  });

  it('do not leave two equal stops side by side', () => {
    const gone: string[] = [];
    const nav = app(() => gone).visit(channel, dm, channel, later);
    gone.push('conversation:dm-ada', 'im:later');
    nav.drift(channel); // later is gone: the tab behind it shows
    expect(nav.can()).toEqual([false, false]);
  });

  it('with no tab open, Back returns to the last place', () => {
    const nav = app(() => []).visit(channel, session, EMPTY);
    expect(nav.can()).toEqual([true, false]);
    expect(nav.go(-1)).toEqual(session);
    expect(nav.go(-1)).toEqual(channel);
  });

  it('the empty main area is a stop only while it is empty', () => {
    const gone: string[] = [];
    const nav = app(() => gone).drift(EMPTY).visit(PLACES.settings!);
    expect(nav.go(-1)).toEqual(EMPTY); // out of Settings again
    expect(nav.go(1)).toEqual(PLACES.settings);
    gone.push('empty:im');
    nav.visit(session);
    expect([nav.go(-1), nav.can()]).toEqual([PLACES.settings, [false, true]]);
    expect(app().drift(EMPTY).visit(session).state.entries).toEqual([session]);
  });
});

describe('the way back of a bot’s page', () => {
  const { channel, thread, dm, bot, worker, session, later, settings } = PLACES as Record<string, NavLocation>;
  const other = at({ kind: 'bot', botId: 'bea', workerId: null });
  /** The app: what is on screen, "Open in Bot", a bot's row, "Back to …" and the two arrows. */
  function app(gone: string[] = []) {
    const exists = (location: NavLocation) => !gone.includes(placeKey({ ...location.place, ...('rootId' in location.place ? { rootId: null } : {}) } as NavPlace));
    let state = initialNav(), gesture = 0;
    const settle = (location: NavLocation, how = {}) => { state = arrive(state, location, { gesture, exists, ...how }); };
    const jump = (index: number | null) => { if (index !== null) { gesture += 1; state = depart(state, index, gesture); const target = state.entries[index]!; if (target.place.kind === 'bot') state = openedByItself(state, target.place.botId); settle({ place: target.place, file: target.file }); } return api; };
    const api = {
      gone,
      visit: (...places: NavLocation[]) => { for (const place of places) { gesture += 1; settle(place); } return api; },
      /** "Open in Bot". `also`: the same click opened the conversation it is in. */
      lead: (to: NavLocation = bot!, also?: NavLocation) => {
        gesture += 1; if (also) settle(also);
        state = lead(state, (to.place as { botId: string }).botId); settle(to, { led: true }); return api;
      },
      row: (to: NavLocation = bot!) => { gesture += 1; state = openedByItself(state, (to.place as { botId: string }).botId); settle(to); return api; },
      back: (id = 'ada') => jump(originEntry(state, id, exists)),
      go: (delta: -1 | 1) => jump(nextEntry(state, delta, exists)),
      /** Where the page of `id` leads back to. */
      of: (id = 'ada') => { const origin = state.origins[id]; return origin && exists({ place: origin, file: null }) ? placeKey(origin) : null; },
      get here() { return placeKey(state.here!.place); },
      get entries() { return state.entries.map(entry => placeKey(entry.place)); },
      get index() { return originEntry(state, 'ada', exists); },
    };
    return api;
  }

  it('leads to that conversation, once, and Forward leads to the bot again, with it', () => {
    const nav = app().visit(channel!, dm!).lead();
    expect([nav.here, nav.of()]).toEqual(['bot:ada', 'conversation:dm-ada']);
    nav.back();
    expect([nav.here, nav.of(), nav.entries]).toEqual(['conversation:dm-ada', null, ['conversation:build', 'conversation:dm-ada', 'bot:ada']]);
    nav.go(1);
    expect([nav.here, nav.of(), nav.entries.length]).toEqual(['bot:ada', 'conversation:dm-ada', 3]);
    // The arrow left does the same as the button.
    nav.go(-1);
    expect([nav.here, nav.of(), nav.go(-1).here]).toEqual(['conversation:dm-ada', null, 'conversation:build']);
  });

  it('stays while the page shows other tabs, a Worker, a file, and while another view is in front', () => {
    const nav = app().visit(thread!).lead().visit(worker!, bot!, { ...bot!, file: FILE }, settings!, bot!, session!, bot!);
    expect([nav.of(), nav.back().here]).toEqual(['conversation:build:m1', 'conversation:build:m1']);
  });

  it('goes when the bot is opened from somewhere else; opened where it is, it stays', () => {
    expect(app().visit(dm!).lead().row().of()).toBe('conversation:dm-ada');
    expect(app().visit(dm!).lead(worker!).row().of()).toBe('conversation:dm-ada');
    for (const from of [session!, settings!, other, channel!]) expect(app().visit(dm!).lead().visit(from).row().of()).toBeNull();
    // From a place that is no conversation, "Open in Bot" has none to give.
    expect(app().visit(dm!).lead().visit(settings!).lead().of()).toBeNull();
  });

  it('is the last conversation, and each visit keeps its own', () => {
    const nav = app().visit(dm!).lead().visit(channel!).lead();
    expect(nav.of()).toBe('conversation:build');
    expect([nav.go(-1).here, nav.go(-1).here, nav.of()]).toEqual(['conversation:build', 'bot:ada', 'conversation:dm-ada']);
    expect([nav.back().here, nav.go(1).of(), nav.go(1).here, nav.go(1).of()]).toEqual(['conversation:dm-ada', 'conversation:dm-ada', 'conversation:build', 'conversation:build']);
  });

  it('is of each bot by itself', () => {
    const nav = app().visit(dm!).lead().visit(channel!).lead(other);
    expect([nav.of('ada'), nav.of('bea')]).toEqual(['conversation:dm-ada', 'conversation:build']);
    expect([nav.back('bea').here, nav.of('ada'), nav.of('bea')]).toEqual(['conversation:build', 'conversation:dm-ada', null]);
  });

  it('leads to Later, Threads and Drafts too', () => {
    for (const place of ['later', 'threads', 'drafts']) expect(app().visit(PLACES[place]!).lead().back().here).toBe(`im:${place}`);
  });

  it('is a visit after its conversation, also when one click opened both', () => {
    const nav = app().visit(later!).lead(bot!, dm!);
    expect(nav.entries).toEqual(['im:later', 'conversation:dm-ada', 'bot:ada']);
    expect([nav.of(), nav.back().here]).toEqual(['conversation:dm-ada', 'conversation:dm-ada']);
  });

  it('is none once that conversation is gone, and is there again with it', () => {
    const nav = app().visit(channel!).lead();
    nav.gone.push('conversation:build');
    expect([nav.of(), nav.index]).toEqual([null, null]);
    nav.gone.pop();
    expect([nav.of(), nav.index]).toEqual(['conversation:build', 0]);
  });

  it('leads to a conversation that fell off the end as well', () => {
    const nav = app().visit(dm!).lead().visit(...Array.from({ length: NAV_LIMIT }, (_, i) => at({ kind: 'session', sessionId: `s${i}` })), bot!);
    expect([nav.of(), nav.index, nav.entries.includes('conversation:dm-ada')]).toEqual(['conversation:dm-ada', null, false]);
  });
});

it('Clear keeps only what is on screen', () => {
  const nav = app().visit(PLACES.channel!, PLACES.session!);
  expect(clearNav(nav.state)).toMatchObject({ entries: [PLACES.session], index: 0, pending: null });
  expect(clearNav(initialNav())).toMatchObject({ entries: [], index: -1 });
});

describe('a tab that goes into another window takes its visits along (v0.8.8)', () => {
  const HERE = 'conversation:build';
  const old = () => app().visit(PLACES.dm!, PLACES.channel!, PLACES.session!, PLACES.thread!, PLACES.later!).state;

  it('its own ones, in their order, up to where it was', () => {
    expect(PLACES.thread && [tabOf(PLACES.thread.place), tabOf(PLACES.settings!.place), tabOf(EMPTY.place), tabOf(PLACES.memory!.place)]).toEqual([HERE, null, null, 'memory:ada:MEMORY.md']);
    expect(visitsOf(old(), HERE)).toMatchObject({ entries: [PLACES.channel, PLACES.thread], index: 1 });
    expect(visitsOf(old(), 'chat:s1')).toMatchObject({ entries: [PLACES.session], index: 0 });
    expect(visitsOf(old(), 'chat:never')).toEqual({ entries: [], index: 0 });
  });

  it('there they come last: Back leads through them, then to what was there', () => {
    const nav = app().visit(PLACES.later!);
    const there = bringVisits(nav.state, visitsOf(old(), HERE));
    expect(there).toMatchObject({ entries: [PLACES.later, PLACES.channel, PLACES.thread], index: 2, pending: null });
    // An empty window has no place of its own, and nothing comes from a tab without visits.
    expect(bringVisits(app().visit(EMPTY).state, visitsOf(old(), HERE)).entries).toMatchObject([PLACES.channel, PLACES.thread]);
    expect(bringVisits(there, { entries: [], index: 0 })).toBe(there);
  });
});

describe('one history for the window, in the order things were seen', () => {
  const PAGES = { general: at({ kind: 'settings', section: 'general' }), agents: at({ kind: 'settings', section: 'agents' }), jobs: at({ kind: 'page', ref: { kind: 'automations' } }) };
  /** The window: the tabs of each view (the front one last), and the pages over
   *  them. A name says where something belongs: `im:a`, `bots:s`, `page:general`. */
  function browser() {
    const tabs: Record<ViewId, string[]> = { im: [], bots: [], files: [] };
    let over: string[] = [];
    let view: ViewId = 'im';
    let nav: NavState = initialNav();
    let gesture = 0;
    const gone = new Set<string>();
    const place = (id: string): NavLocation => (id.startsWith('page:') ? PAGES[id.slice(5) as keyof typeof PAGES] : at({ kind: 'session', sessionId: id }));
    const exists = ({ place: { kind, ...rest } }: NavLocation) => (kind === 'empty' ? tabs[(rest as { view: ViewId }).view].length === 0 : !gone.has((rest as { sessionId?: string }).sessionId ?? ''));
    const front = () => over.at(-1) ?? tabs[view].at(-1);
    const settle = (closed = false) => { const id = front(); nav = arrive(nav, id ? place(id) : at({ kind: 'empty', view }), { gesture, exists, closed }); };
    const bring = (id: string) => {
      if (id.startsWith('page:')) { over = [...over.filter(page => page !== id), id]; return; }
      over = []; view = id.split(':')[0] as ViewId;
      tabs[view] = [...tabs[view].filter(tab => tab !== id), id];
    };
    const api = {
      /** A click on something: in a list, a link, a tab. */
      click: (...ids: string[]) => { for (const id of ids) { gesture += 1; bring(id); settle(); } return api; },
      /** A click in the rail on a view: what is there comes back. */
      rail: (...views: ViewId[]) => { for (const to of views) { gesture += 1; over = []; view = to; settle(); } return api; },
      /** Closes the page, or the tab in front, or one behind it. */
      close: (id?: string) => {
        gesture += 1;
        if (id) tabs[view] = tabs[view].filter(tab => tab !== id); else if (over.length > 0) over = over.slice(0, -1); else tabs[view].pop();
        settle(true);
        return api;
      },
      remove: (id: string) => { gone.add(id); for (const at of ['im', 'bots', 'files'] as const) tabs[at] = tabs[at].filter(tab => tab !== id); settle(); return api; },
      go: (delta: -1 | 1) => {
        const index = nextEntry(nav, delta, exists);
        if (index === null) return api;
        gesture += 1;
        nav = depart(nav, index, gesture);
        const target = nav.entries[index]!;
        if (target.place.kind === 'empty') { over = []; view = target.place.view; }
        else bring(target.place.kind === 'session' ? target.place.sessionId : `page:${Object.keys(PAGES).find(name => PAGES[name as keyof typeof PAGES] === target)}`);
        settle();
        return api;
      },
      back: (steps = 1) => { for (let i = 0; i < steps; i += 1) api.go(-1); return api.here; },
      forward: (steps = 1) => { for (let i = 0; i < steps; i += 1) api.go(1); return api.here; },
      get here() { return front() ?? `nothing in ${view}`; },
      get tabs() { return [...tabs[view]].sort(); },
      get can() { return [nextEntry(nav, -1, exists) !== null, nextEntry(nav, 1, exists) !== null]; },
      get length() { return nav.entries.length; },
    };
    return api;
  }

  it('Back brings the tab before to the front, Forward the next, and no tab opens or closes', () => {
    const app = browser().click('im:a', 'im:b', 'im:c');
    expect([app.back(), app.back(), app.can]).toEqual(['im:b', 'im:a', [false, true]]);
    expect([app.forward(2), app.can, app.tabs]).toEqual(['im:c', [true, false], ['im:a', 'im:b', 'im:c']]);
  });

  it('a click on a tab is a visit like any other', () => {
    const app = browser().click('im:a', 'im:b', 'im:a', 'im:b');
    expect([app.back(), app.back(), app.back(), app.can[0]]).toEqual(['im:a', 'im:b', 'im:a', false]);
  });

  it('the rail is one too: from the channel to Bots, Back is the channel and Forward the bot', () => {
    const app = browser().click('bots:ada', 'im:a').rail('bots');
    expect([app.here, app.back(), app.forward()]).toEqual(['bots:ada', 'im:a', 'bots:ada']);
    // It does not matter how long the bot had been there.
    expect([app.back(2), app.can]).toEqual(['bots:ada', [false, true]]);
  });

  it('several switches in a row come back one by one', () => {
    const app = browser().click('im:a', 'bots:s', 'files:f').rail('im', 'bots', 'files', 'im');
    expect([app.back(), app.back(), app.back(), app.back()]).toEqual(['files:f', 'bots:s', 'im:a', 'files:f']);
    expect([app.back(2), app.can, app.forward(6), app.can]).toEqual(['im:a', [false, true], 'im:a', [true, false]]);
    // The view that is there already is no visit.
    expect(app.rail('im', 'im').length).toBe(7);
  });

  it('a view without a tab is a place while it is empty', () => {
    const app = browser().click('im:a').rail('files', 'bots');
    expect([app.here, app.back(), app.back(), app.forward()]).toEqual(['nothing in bots', 'nothing in files', 'im:a', 'nothing in files']);
    // Something opened there takes its place.
    expect([app.click('files:f').back(), app.forward()]).toEqual(['im:a', 'files:f']);
  });

  it('something of another view opened from here, and on from there', () => {
    const app = browser().click('im:a', 'im:b', 'bots:s', 'im:c', 'bots:t');
    expect([app.back(), app.back(), app.back(), app.back(), app.can]).toEqual(['im:c', 'bots:s', 'im:b', 'im:a', [false, true]]);
    expect([app.forward(3), app.click('bots:u').can, app.back()]).toEqual(['im:c', [true, false], 'im:c']);
  });

  it('closing a tab is none, and Forward opens it again; Back opens one that was closed later', () => {
    const app = browser().click('im:a', 'im:b').close();
    expect([app.here, app.tabs, app.can]).toEqual(['im:a', ['im:a'], [false, true]]);
    expect([app.forward(), app.tabs]).toEqual(['im:b', ['im:a', 'im:b']]);
    expect(app.click('im:a').close('im:b').tabs).toEqual(['im:a']);
    expect([app.back(), app.tabs]).toEqual(['im:b', ['im:a', 'im:b']]);
    // What it leaves for takes its place, when that is not where it came from.
    expect(browser().click('im:a', 'bots:s', 'im:b').close().back()).toBe('bots:s');
  });

  it('the last tab of a view closed: Back opens it again, also after a look elsewhere', () => {
    const app = browser().click('bots:s', 'im:a').close();
    expect([app.here, app.back(), app.can]).toEqual(['nothing in im', 'im:a', [true, false]]);
    expect(app.close().rail('bots').back(2)).toBe('im:a');
  });

  it('a tab opened again is a visit', () => {
    const app = browser().click('im:a', 'im:b', 'im:c').close('im:b').click('im:b');
    expect([app.back(), app.back(), app.back()]).toEqual(['im:c', 'im:b', 'im:a']);
  });

  it('a deleted one is skipped, and what shows instead takes its place', () => {
    const app = browser().click('im:a', 'im:b', 'im:c').remove('im:c');
    expect(app.here).toBe('im:b');
    expect([app.back(), app.can]).toEqual(['im:a', [false, true]]);
    expect(browser().click('im:a', 'bots:s').rail('im').remove('bots:s').click('im:b').back(2)).toBe('im:a');
  });

  it('pages are places: Back leads out of them to where they were opened', () => {
    const app = browser().click('im:a', 'page:general', 'page:agents').rail('bots');
    expect([app.back(), app.back(), app.back()]).toEqual(['page:agents', 'page:general', 'im:a']);
    expect(app.forward(3)).toBe('nothing in bots');
  });

  it('leaving a page is none: it goes back out, past everything it showed', () => {
    const app = browser().click('im:a', 'im:b', 'page:general', 'page:agents').close().close();
    expect([app.here, app.back(), app.forward(2)]).toEqual(['im:b', 'im:a', 'page:general']);
    // The rail is a visit, also to the view under the page.
    expect(app.rail('im').back()).toBe('page:general');
    // Come back to, it lies over the view that is there; that takes the place of all it showed.
    const over = browser().click('bots:s', 'page:general', 'page:agents', 'im:a');
    expect([over.back(), over.close().here, over.back(), over.forward()]).toEqual(['page:agents', 'im:a', 'bots:s', 'im:a']);
    // Out of Settings to the page under it, and Forward to Settings again.
    const under = browser().click('im:a', 'page:jobs', 'page:general').close();
    expect([under.here, under.forward(), under.back(2)]).toEqual(['page:jobs', 'page:general', 'im:a']);
    const start = browser().click('page:jobs').close();
    expect([start.here, start.length]).toEqual(['nothing in im', 1]);
  });

  it('keeps the last fifty, over all views', () => {
    const app = browser();
    for (let i = 0; i < NAV_LIMIT; i += 1) app.click(`im:${i}`, `bots:${i}`);
    expect(app.length).toBe(NAV_LIMIT);
    expect([app.back(NAV_LIMIT), app.can]).toEqual(['im:25', [false, true]]);
  });
});
