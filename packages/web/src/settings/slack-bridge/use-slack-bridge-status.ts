/**
 * The Slack Bridge page's data (slack-bridge.md §8, §11):
 *
 * 1. Capability gating: `features.slackBridge` first (0.8.3 contract). When
 *    it is absent or false (or `/api/capabilities` is a 404), no other Slack
 *    Bridge call is made. What the page learns also updates the Settings
 *    nav/search gate (capability.ts).
 * 2. One `GET /status` on open. A 404 there reads the flag again and shows
 *    the variant for its reason (`unsupported` if it still says available).
 * 3. Live status: each `slack_bridge:status` event from the app socket is
 *    applied at once, then one status read follows, debounced to 500 ms.
 *    One read when the socket comes back, and one when the page is shown
 *    again. Nothing is read while the page is hidden.
 * 4. Polling only while a channel discovery pass runs (0.8.3): every 2 s
 *    while `syncing` is true and the page is visible; it stops as soon as a
 *    read says the pass is over. There is no other timer.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  loadSlackBridgeAvailability,
  loadSlackBridgeStatus,
  SlackBridgeRequestError,
  type SlackBridgeStatus,
  type SlackBridgeStatusEvent,
} from '../../api.js';
import { parseSlackBridgeEvent, useSlackBridgeApp, type SlackBridgeSocketState } from './app-bridge.js';
import { noteSlackBridgeCapability } from './capability.js';
import { applyStatusEvent } from './status-model.js';

export type SlackBridgePhase =
  | { kind: 'loading' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'error'; error: SlackBridgeRequestError | Error }
  | { kind: 'ready'; status: SlackBridgeStatus };

export const EVENT_READ_DEBOUNCE_MS = 500;
/** 0.8.3: the status read interval while `syncing` is true (and only then). */
export const SYNC_POLL_MS = 2_000;

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export interface SlackBridgeStatusModel {
  phase: SlackBridgePhase;
  /** Starts over: the flag, then the status (Try again). */
  reload: () => void;
  /** One status read (after a write, an event or a timer). Null: nothing new. */
  refresh: () => Promise<SlackBridgeStatus | null>;
  /** Replaces the page state with a status the Host returned. */
  replace: (status: SlackBridgeStatus) => void;
  /** After `POST /sync` was queued: shows the pass as running, which starts
   *  the sync polling until a read says it is over. */
  markSyncing: () => void;
  /** Called with each live event the page applied (for announcements). */
  lastEvent: SlackBridgeStatusEvent | null;
}

export function useSlackBridgeStatus(): SlackBridgeStatusModel {
  const app = useSlackBridgeApp();
  const [phase, setPhase] = useState<SlackBridgePhase>({ kind: 'loading' });
  const [lastEvent, setLastEvent] = useState<SlackBridgeStatusEvent | null>(null);
  const [visible, setVisible] = useState(pageVisible);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const generation = useRef(0);
  const mounted = useRef(true);

  const toUnavailable = useCallback(async (gen: number) => {
    try {
      const flag = await loadSlackBridgeAvailability();
      if (gen !== generation.current || !mounted.current) return;
      noteSlackBridgeCapability(false);
      setPhase({ kind: 'unavailable', reason: flag.available ? 'unsupported' : String(flag.reason ?? 'unsupported') });
    } catch (error) {
      if (gen !== generation.current || !mounted.current) return;
      setPhase({ kind: 'error', error: error as Error });
    }
  }, []);

  const readStatus = useCallback(async (gen: number, quiet: boolean): Promise<SlackBridgeStatus | null> => {
    try {
      const status = await loadSlackBridgeStatus();
      if (gen !== generation.current || !mounted.current) return null;
      if ('unavailable' in status) { await toUnavailable(gen); return null; }
      setPhase({ kind: 'ready', status });
      return status;
    } catch (error) {
      if (gen !== generation.current || !mounted.current) return null;
      // A failed background read keeps what the page shows.
      if (quiet && phaseRef.current.kind === 'ready') return null;
      setPhase({ kind: 'error', error: error as Error });
      return null;
    }
  }, [toUnavailable]);

  const reload = useCallback(() => {
    const gen = ++generation.current;
    setPhase({ kind: 'loading' });
    void (async () => {
      try {
        const flag = await loadSlackBridgeAvailability();
        if (gen !== generation.current || !mounted.current) return;
        noteSlackBridgeCapability(flag.available);
        if (!flag.available) { setPhase({ kind: 'unavailable', reason: String(flag.reason ?? 'unsupported') }); return; }
      } catch (error) {
        if (gen !== generation.current || !mounted.current) return;
        setPhase({ kind: 'error', error: error as Error });
        return;
      }
      await readStatus(gen, false);
    })();
  }, [readStatus]);

  const refresh = useCallback(async () => {
    return phaseRef.current.kind === 'ready' ? readStatus(generation.current, true) : null;
  }, [readStatus]);

  const replace = useCallback((status: SlackBridgeStatus) => {
    setPhase({ kind: 'ready', status });
  }, []);

  const markSyncing = useCallback(() => {
    setPhase(current => (current.kind === 'ready' ? { kind: 'ready', status: { ...current.status, syncing: true } } : current));
  }, []);

  useEffect(() => {
    mounted.current = true;
    reload();
    return () => { mounted.current = false; generation.current += 1; };
  }, [reload]);

  // Page visibility: no reads while hidden, one read when shown.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onChange = () => {
      const now = pageVisible();
      setVisible(now);
      if (now) void refresh();
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [refresh]);

  // Live events and socket state.
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const source = app.events;
    if (!source) return;
    let previous: SlackBridgeSocketState | null = null;
    const offState = source.onState?.(state => {
      if (state === 'open' && previous !== null && previous !== 'open') void refresh();
      previous = state;
    });
    const offMessage = source.onMessage(raw => {
      const event = parseSlackBridgeEvent(raw);
      if (!event) return;
      setPhase(current => (current.kind === 'ready' ? { kind: 'ready', status: applyStatusEvent(current.status, event) } : current));
      setLastEvent(event);
      if (debounce.current) clearTimeout(debounce.current);
      debounce.current = setTimeout(() => { debounce.current = null; if (pageVisible()) void refresh(); }, EVENT_READ_DEBOUNCE_MS);
    });
    return () => {
      offState?.();
      offMessage();
      if (debounce.current) { clearTimeout(debounce.current); debounce.current = null; }
    };
  }, [app.events, refresh]);

  // Poll only while a discovery pass runs; a read with `syncing: false`
  // (or a hidden page) stops it.
  const syncing = phase.kind === 'ready' && phase.status.syncing === true;
  useEffect(() => {
    if (!syncing || !visible) return;
    const timer = setInterval(() => { void refresh(); }, SYNC_POLL_MS);
    return () => clearInterval(timer);
  }, [syncing, visible, refresh]);

  return { phase, reload, refresh, replace, markSyncing, lastEvent };
}
