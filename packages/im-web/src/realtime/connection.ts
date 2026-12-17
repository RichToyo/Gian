import { api, isMock } from '../api/http';
import type { EventsResponse, WebEvent } from '../api/contract';

export type ConnectionState = 'live' | 'reconnecting' | 'offline' | 'restored';

export function connectRealtime(latestSeq: number, onEvent: (event: WebEvent) => void, onState: (state: ConnectionState) => void, onAuthLost: () => void) {
  if (isMock) { onState('live'); return () => undefined; }
  let closed = false;
  let socket: WebSocket | null = null;
  let attempts = 0;
  let retry: ReturnType<typeof setTimeout>;
  let catchingUp = false;
  let pendingCatchUp = false;
  const stored = localStorage.getItem('im.lastSeq');
  const parsed = stored !== null ? Number(stored) : NaN;
  let seq = Number.isFinite(parsed) && parsed >= 0 && parsed <= latestSeq ? parsed : latestSeq;
  const catchUp = async () => {
    if (closed) return;
    if (catchingUp) { pendingCatchUp = true; return; }
    catchingUp = true;
    try {
      do {
        pendingCatchUp = false;
        let hasMore = true;
        while (hasMore && !closed) {
          const page = await api<EventsResponse>(`/events?after_seq=${seq}`);
          for (const event of page.events) {
            if (event.seq > seq) { onEvent(event); seq = event.seq; }
          }
          if (typeof page.next_seq === 'number' && page.next_seq > seq) {
            seq = page.next_seq;
          }
          localStorage.setItem('im.lastSeq', String(seq));
          hasMore = Boolean(page.has_more);
        }
      } while (pendingCatchUp && !closed);
    } catch {
      // Transient fetch failure; next wake, reconnect, or visibility change retries from seq.
    } finally { catchingUp = false; }
  };
  const open = () => {
    if (closed || !navigator.onLine) { onState('offline'); return; }
    const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
    socket = new WebSocket(`${protocol}://${location.host}/v1/web/ws?after_seq=${seq}`);
    socket.onopen = () => { const recovered = attempts > 0; attempts = 0; onState(recovered ? 'restored' : 'live'); void catchUp(); };
    socket.onmessage = () => void catchUp();
    socket.onclose = event => {
      if (closed) return;
      if (event.code === 4401) { onAuthLost(); return; }
      attempts++;
      onState(navigator.onLine ? 'reconnecting' : 'offline');
      retry = setTimeout(open, Math.min(30000, 1000 * 2 ** Math.min(attempts - 1, 5)) * (0.85 + Math.random() * 0.3));
    };
    socket.onerror = () => socket?.close();
  };
  const online = () => { clearTimeout(retry); socket?.close(); open(); };
  const offline = () => { onState('offline'); socket?.close(); };
  const visible = () => document.visibilityState === 'visible' && void catchUp();
  addEventListener('online', online); addEventListener('offline', offline); document.addEventListener('visibilitychange', visible);
  open();
  return () => { closed = true; clearTimeout(retry); socket?.close(); removeEventListener('online', online); removeEventListener('offline', offline); document.removeEventListener('visibilitychange', visible); };
}
