/**
 * What a tab takes along into another window (v0.8.8). A new window is a new
 * page: what the old page only had in its memory would be gone. So whatever
 * keeps something of a tab there says here how to pack it and how to put it
 * back (`carries`), beside the code that keeps it. What all windows share (the
 * drafts, the settings, what is on its way) is not here: nobody has to carry it.
 *
 * Everything packed is plain data, because it goes through the main process.
 */
import { useContext, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { TabIdContext, bringEdits, movedEdits } from './dirty-tabs.js';
import { tabKey, type TabRef } from './model.js';

interface Carrier<T> {
  /** What this page has of the tab; undefined: nothing. */
  pack(ref: TabRef, id: string): T | undefined;
  unpack(value: T, ref: TabRef, id: string): void;
}
export type Packed = Record<string, unknown>;

const carriers = new Map<string, Carrier<never>>();
/** What came for code that this page has not loaded yet. */
const early = new Map<string, Array<{ value: unknown; ref: TabRef }>>();

const unpackOne = (name: string, value: unknown, ref: TabRef): void => {
  try { carriers.get(name)!.unpack(value as never, ref, tabKey(ref)); } catch (error) { console.error('[windows] a tab came without its', name, error); }
};

export function carries<T>(name: string, carrier: Carrier<T>): void {
  carriers.set(name, carrier as unknown as Carrier<never>);
  for (const { value, ref } of early.get(name) ?? []) unpackOne(name, value, ref);
  early.delete(name);
}

/** Some keep their place only when they go. For a move they do it before (`beforePack`). */
const keepers = new Set<() => void>();
export const beforePack = (keep: () => void): (() => void) => { keepers.add(keep); return () => { keepers.delete(keep); }; };

export function packTab(ref: TabRef): Packed {
  for (const keep of keepers) keep();
  return Object.fromEntries([...carriers].flatMap(([name, carrier]) => {
    const value: unknown = carrier.pack(ref, tabKey(ref));
    return value === undefined ? [] : [[name, value]];
  }));
}

/** Before the tab opens: its page starts with what is there then. */
export function unpackTab(ref: TabRef, packed: Packed): void {
  for (const [name, value] of Object.entries(packed)) {
    if (carriers.has(name)) unpackOne(name, value, ref);
    else early.set(name, [...early.get(name) ?? [], { value, ref }]);
  }
}

carries<unknown>('edits', { pack: (_ref, id) => movedEdits(id) ?? undefined, unpack: (edits, _ref, id) => bringEdits(id, edits) });

// ─── Forms ─────────────────────────────────────────────────────────────────

/** What is typed in the forms of the tabs, and what came with one. */
const typed = new Map<string, { tab: string; value: unknown }>();
const brought = new Map<string, unknown>();
carries<Array<[string, unknown]>>('forms', {
  pack: (_ref, id) => {
    const here = [...typed].flatMap(([name, { tab, value }]): Array<[string, unknown]> => (tab === id ? [[name, value]] : []));
    return here.length > 0 ? here : undefined;
  },
  unpack: forms => { for (const [name, value] of forms) brought.set(name, value); },
});

/** What came along under this name, for the form that starts now. */
export const broughtAlong = <T,>(name: string): T | undefined => brought.get(name) as T | undefined;
/** A form's `value` goes along with its tab while there is something `in` it.
 *  `name` is the same in both windows and nowhere else. */
export function useGoesAlong(name: string, value: unknown, there: boolean): void {
  const tab = useContext(TabIdContext);
  useEffect(() => { brought.delete(name); }, [name]);
  useEffect(() => {
    if (tab === null || !there) return;
    typed.set(name, { tab, value });
    return () => { typed.delete(name); };
  }, [name, tab, value, there]);
}
/** `useState` for a form whose words go along. */
export function useCarried<T>(name: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => broughtAlong<T>(name) ?? initial);
  useGoesAlong(name, value, value !== initial);
  return [value, setValue];
}
