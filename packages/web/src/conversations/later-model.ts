/**
 * Message-level Later (PRD §4.2; M4.2), separate from the session-level
 * Later in Bots & Sessions (P5). One state per local IM extras adapter, so
 * the sidebar count, the Later tab and each message's Save button agree.
 * Saved items are the Host's (local IM extras `later`, M4.H).
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { LaterItem, LocalImExtras } from './local-im-extras.js';

export class LaterState {
  items: readonly LaterItem[] = [];
  loaded = false;
  error: string | null = null;
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  constructor(private readonly extras: LocalImExtras) {}

  get served(): boolean { return this.extras.supports('later'); }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getVersion = (): number => this.version;
  load(): Promise<void> {
    if (!this.served) return Promise.resolve();
    this.loading ??= this.extras.laterItems().then(list => { this.items = list; this.loaded = true; this.error = null; this.bump(); },
      (error: unknown) => { this.error = error instanceof Error ? error.message : String(error); this.loaded = true; this.bump(); })
      .finally(() => { this.loading = null; });
    return this.loading;
  }
  savedFor(channelId: string, entryId: string): LaterItem | null {
    return this.items.find(item => item.channelId === channelId && item.entryId === entryId) ?? null;
  }
  async save(item: Omit<LaterItem, 'id' | 'savedAt' | 'done'>): Promise<void> {
    const saved = await this.extras.saveLater(item);
    this.items = [saved, ...this.items.filter(other => other.id !== saved.id)];
    this.bump();
  }
  async setDone(id: string, done: boolean): Promise<void> {
    await this.extras.setLaterDone(id, done);
    this.items = this.items.map(item => (item.id === id ? { ...item, done } : item));
    this.bump();
  }
  async remove(id: string): Promise<void> {
    await this.extras.removeLater(id);
    this.items = this.items.filter(item => item.id !== id);
    this.bump();
  }
  private bump(): void {
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }
}

const states = new WeakMap<LocalImExtras, LaterState>();
export function laterState(extras: LocalImExtras): LaterState {
  let state = states.get(extras);
  if (!state) { state = new LaterState(extras); states.set(extras, state); }
  return state;
}

/** The saved items, live (loaded once per adapter). */
export function useLater(extras: LocalImExtras): LaterState {
  const state = laterState(extras);
  useSyncExternalStore(state.subscribe, state.getVersion);
  useEffect(() => { if (!state.loaded) void state.load(); }, [state]);
  return state;
}
