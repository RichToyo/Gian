// The desktop app's windows as a page sees them (shared/windows.ts), made up.
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { GianTabPlaces, GianTerminal, GianWindowInfo, GianWindowsApi } from '@gian/shared';

export interface FakeWindows {
  api: GianWindowsApi;
  /** What this page asked the others, and what they say to it. */
  asked: Array<{ to: string; what: string; args: unknown[]; size?: { width: number; height: number }; quiet?: boolean }>;
  reply: (to: string, what: string, args: unknown[]) => unknown;
  /** The windows there are now, and the page hears of it. */
  now(...windows: GianWindowInfo[]): void;
  /** Another window's page asks this one: its answer. */
  ask(what: string, ...args: unknown[]): Promise<unknown>;
  /** What the page said last about its tabs, and every `close`. */
  reported: { tabs: string[]; name: string | null } | null;
  /** And about its terminals. */
  terminals: GianTerminal[];
  closes: boolean[];
  /** The desktop app says at last which windows there are, and what this one had (`held`). */
  answer(): void;
  /** What it said of a tab that is dragged beyond its edge, and what it hears. */
  dragged: unknown[][];
  /** Where it said that a tab can be taken with the first press. */
  places: GianTabPlaces[];
  onDrag: { start: () => boolean; picture: () => boolean; drop: () => { to: string; at?: unknown } | null };
}

/** The page's code asks once, as it is loaded, which window it is in. setup.ts
 *  has loaded some of it, so all of it is loaded again, after this:
 *  `await vi.hoisted(async () => (await import('./gian-windows.js')).fakeWindows(…))`. */
export function fakeWindows(small: boolean, id = 'w1', waited = false, { kept = [], held = false }: { kept?: GianTerminal[]; held?: boolean } = {}): FakeWindows {
  let answer = () => {};
  const answered = held ? new Promise<void>(resolve => { answer = resolve; }) : null;
  let hear: ((id: number, what: string, args: unknown[]) => void) | null = null;
  let tell: ((windows: GianWindowInfo[]) => void) | null = null;
  let list: GianWindowInfo[] = [];
  const open = new Map<number, (value: unknown) => void>();
  const fake: FakeWindows = {
    asked: [], reply: () => true, reported: null, terminals: [], closes: [], answer: () => { answer(); }, dragged: [], places: [], onDrag: { start: () => true, picture: () => true, drop: () => null },
    now: (...windows) => { list = windows; act(() => tell?.(windows)); },
    ask: async (what, ...args) => {
      // The page draws what it is asked for before it answers: in `act` it would only do so afterwards.
      const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      react.IS_REACT_ACT_ENVIRONMENT = false;
      try {
        return await new Promise(resolve => { const n = open.size + 1; open.set(n, resolve); hear!(n, what, structuredClone(args)); });
      } finally { react.IS_REACT_ACT_ENVIRONMENT = true; }
    },
    api: {
      id, small,
      ask: async (to, what, args, how) => { fake.asked.push({ to, what, args: structuredClone(args), ...how }); return fake.reply(to, what, args); },
      listen: async asked => { hear = asked; await answered; return { windows: list, asked: waited, terminals: structuredClone(kept) }; },
      answer: (n, value) => open.get(n)?.(value),
      onChanged: listener => { tell = listener; return () => { tell = null; }; },
      report: (tabs, name, terminals = []) => { fake.reported = { tabs, name }; fake.terminals = structuredClone(terminals); },
      close: busy => { fake.closes.push(busy === true); },
      drag: {
        start: async held => { fake.dragged.push(['start', structuredClone(held)]); return fake.onDrag.start(); },
        picture: async part => { fake.dragged.push(['picture', part]); return fake.onDrag.picture(); },
        sign: () => { fake.dragged.push(['sign']); },
        back: () => { fake.dragged.push(['back']); },
        drop: async () => { fake.dragged.push(['drop']); return fake.onDrag.drop(); },
        end: moved => { fake.dragged.push(['end', moved]); },
        places: report => { fake.places.push(structuredClone(report)); },
      },
    },
  };
  vi.resetModules();
  window.gianDesktop = { windows: fake.api } as unknown as typeof window.gianDesktop;
  return fake;
}

/** What setup.ts does after each test, for the page's code that was loaded again. */
export async function resetPage(): Promise<void> {
  (await import('../src/bots/bots-store.js')).__resetBotsStoreForTests();
  (await import('../src/workbench/dirty-tabs.js')).__resetDirtyTabsForTests();
  (await import('../src/controllers/event-subscriptions.js')).__resetEventSubscriptionsForTests();
  (await import('../src/connectors8/connectors-adapter.js')).__resetConnectorsAdapterForTests();
  (await import('../src/connectors8/inbound.js')).__resetInboundForTests();
  (await import('../src/botsv8/bot-side.js')).__resetBotSidesForTests();
  (await import('../src/nav/recent-places.js')).__resetRecentForTests();
  (await import('../src/workbench/kept-state.js')).__resetKeptStateForTests();
  (await import('../src/workbench/scroll-memory.js')).__resetScrollMemoryForTests();
}
