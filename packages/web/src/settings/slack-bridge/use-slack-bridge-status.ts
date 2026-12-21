/**
 * The Slack Bridge page's data (slack-bridge.md §8, §11):
 *
 * 1. Capability gating: `features.slackBridgeStatus` first. When it is not
 *    available (each `reason`, or a 404 on `/api/capabilities`), no other
 *    Slack Bridge call is made.
 * 2. One `GET /status` on open. A 404 there reads the flag again and shows
 *    the variant for its reason (`unsupported` if it still says available).
 * 3. Live status: each `slack_bridge:status` event from the app socket is
 *    applied at once, then one status read follows, debounced to 500 ms.
 * 4. A read every 15 s while visible; one read when the socket comes back.
 *    Nothing is read while the page is
 *    hidden; one read when it is shown again.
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
import { applyStatusEvent } from './status-model.js';

export type SlackBridgePhase =
  | { kind: 'loading' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'error'; error: SlackBridgeRequestError | Error }
  | { kind: 'ready'; status: SlackBridgeStatus };

export const EVENT_READ_DEBOUNCE_MS = 500;
export const FALLBACK_READ_MS = 15_000;

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export interface SlackBridgeStatusModel {
  phase: SlackBridgePhase;
  /** Starts over: the flag, then the status (Try again). */
  reload: () => void;
  /** One status read (after a write, an event or a timer). */
  refresh: () => Promise<void>;
  /** Replaces the page state with a status the Host returned. */
  replace: (status: SlackBridgeStatus) => void;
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
      setPhase({ kind: 'unavailable', reason: flag.available ? 'unsupported' : String(flag.reason ?? 'unsupported') });
    } catch (error) {
      if (gen !== generation.current || !mounted.current) return;
      setPhase({ kind: 'error', error: error as Error });
    }
  }, []);

  const readStatus = useCallback(async (gen: number, quiet: boolean) => {
    try {
      const status = await loadSlackBridgeStatus();
      if (gen !== generation.current || !mounted.current) return;
      if ('unavailable' in status) { await toUnavailable(gen); return; }
      setPhase({ kind: 'ready', status });
    } catch (error) {
      if (gen !== generation.current || !mounted.current) return;
      // A failed background read keeps what the page shows.
      if (quiet && phaseRef.current.kind === 'ready') return;
      setPhase({ kind: 'error', error: error as Error });
    }
  }, [toUnavailable]);

  const reload = useCallback(() => {
    const gen = ++generation.current;
    setPhase({ kind: 'loading' });
    void (async () => {
      try {
        const flag = await loadSlackBridgeAvailability();
        if (gen !== generation.current || !mounted.current) return;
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
    if (phaseRef.current.kind !== 'ready') return;
    await readStatus(generation.current, true);
  }, [readStatus]);

  const replace = useCallback((status: SlackBridgeStatus) => {
    setPhase({ kind: 'ready', status });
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

  // The periodic read also covers a socket that receives no status events.
  const ready = phase.kind === 'ready';
  useEffect(() => {
    if (!ready || !visible) return;
    const timer = setInterval(() => { void refresh(); }, FALLBACK_READ_MS);
    return () => clearInterval(timer);
  }, [ready, visible, refresh]);

  return { phase, reload, refresh, replace, lastEvent };
}
