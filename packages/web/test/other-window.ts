/**
 * Another window of Gian in a test: over the same storage, which tells every
 * window but the one that wrote.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** The other window writes (or, with `null`, removes) a key, and this one hears of it. */
export function writtenElsewhere(key: string, value: unknown): void {
  const text = value === null ? null : typeof value === 'string' ? value : JSON.stringify(value);
  const oldValue = localStorage.getItem(key);
  if (text === null) localStorage.removeItem(key); else localStorage.setItem(key, text);
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: text, storageArea: localStorage })); });
}

/** The browser's locks, as far as Gian uses them: one holder, the others wait. `close` is a page that goes. */
export function browserLocks() {
  const held = new Map<string, () => void>();
  const waiting = new Map<string, Array<() => void>>();
  const give = (name: string) => { held.delete(name); waiting.get(name)?.shift()?.(); };
  const request = (name: string, ...rest: unknown[]) => new Promise((resolve, reject) => {
    const work = rest.at(-1) as () => unknown, { signal } = (rest.length > 1 ? rest[0] : {}) as { signal?: AbortSignal };
    const run = () => {
      let done = () => {};
      const gone = new Promise<void>(go => { done = go; });
      held.set(name, done);
      void Promise.race([gone, Promise.resolve(work())]).then(value => { give(name); resolve(value); });
    };
    if (!held.has(name)) { void Promise.resolve().then(run); held.set(name, () => {}); return; }
    const queue = waiting.get(name) ?? [];
    waiting.set(name, queue);
    queue.push(run);
    signal?.addEventListener('abort', () => { waiting.set(name, (waiting.get(name) ?? []).filter(next => next !== run)); reject(new DOMException('no more', 'AbortError')); });
  });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
  return {
    close: (page: string) => held.get(`gian.page:${page}`)?.(),
    remove: () => { delete (navigator as { locks?: unknown }).locks; },
  };
}

/**
 * Several windows, each with its own copy of the modules `load` imports. What
 * happens in `in(window, …)`, and all that comes of it later, happens there.
 */
export function windowsOver() {
  const here = new AsyncLocalStorage<number>();
  const hears: Array<Array<(event: Event) => void>> = [];
  const fronts: Array<Array<(event: Event) => void>> = [];
  const state = { lag: 0 };
  const real = { set: Storage.prototype.setItem, remove: Storage.prototype.removeItem, listen: window.addEventListener };
  const tell = (key: string, oldValue: string | null, newValue: string | null) => {
    const writer = here.getStore();
    if (writer === undefined || oldValue === newValue) return;
    const event = new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage });
    hears.forEach((listeners, index) => {
      if (index !== writer) setTimeout(() => here.run(index, () => { for (const listener of listeners) listener(event); }), state.lag);
    });
  };
  Storage.prototype.setItem = function (key: string, value: string) { const before = this.getItem(key); real.set.call(this, key, value); if (this === localStorage) tell(key, before, value); };
  Storage.prototype.removeItem = function (key: string) { const before = this.getItem(key); real.remove.call(this, key); if (this === localStorage) tell(key, before, null); };
  window.addEventListener = function (this: Window, type: string, listener: (event: Event) => void, ...rest: []) {
    const page = here.getStore();
    if (type === 'storage' && page !== undefined) hears[page]!.push(listener);
    else if (type === 'focus' && page !== undefined) fronts[page]!.push(listener);
    else real.listen.call(this, type, listener, ...rest);
  } as typeof window.addEventListener;
  return {
    /** How long until the others hear of something (ms). */
    set lag(ms: number) { state.lag = ms; },
    async open<Modules>(load: () => Promise<Modules>): Promise<{ modules: Modules; do: <Value>(work: (modules: Modules) => Value) => Value; focus: () => void; close: () => void }> {
      const index = hears.push([]) - 1;
      fronts.push([]);
      vi.resetModules();
      const modules = await here.run(index, load);
      return {
        modules, do: work => here.run(index, () => work(modules)), close: () => { hears[index] = []; fronts[index] = []; },
        focus: () => here.run(index, () => { for (const listener of fronts[index]!) listener(new Event('focus')); }),
      };
    },
    done: () => { Storage.prototype.setItem = real.set; Storage.prototype.removeItem = real.remove; window.addEventListener = real.listen; },
  };
}
