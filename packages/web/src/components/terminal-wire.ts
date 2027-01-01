import type { TerminalDrawing } from '@gian/shared';
import type { GianWs } from '../ws.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';

export interface ExitState { alive: boolean; code: number | null; signal: string | null }
/** A part of a terminal's output, up to this byte, and how large it was drawn. */
export interface DrawnSize { cols: number; rows: number; until: number }

export interface TerminalWire {
  sendInput(bytes: Uint8Array): void;
  sendResize(cols: number, rows: number): void;
  requestReplay(): void;
  spawn?(cols: number, rows: number): void;
  subscribe(handlers: {
    onChunk: (bytes: Uint8Array) => void;
    onReplay: (said: Uint8Array, state: ExitState, sizes: DrawnSize[]) => void;
    onExit?: (exitCode: number | null, signal: string | null) => void;
  }): () => void;
  dispose?(): void;
}

/** The Host keeps this much of a terminal's output, the latest (host-go/internal/terminal). */
const REPLAY_BYTES = 1024 * 1024;
const SIZES_KEPT = 100;
/**
 * How large the terminals of this page were, from which byte of their output on.
 * A shell draws for the size it has: at another one its prompts would leave
 * lines behind, or wipe out what is above them.
 */
const drawings = new Map<string, TerminalDrawing>();
export function terminalDrawing(termId: string): TerminalDrawing {
  if (!drawings.has(termId)) drawings.set(termId, { said: 0, sizes: [] });
  return drawings.get(termId)!;
}
export const setTerminalDrawing = (termId: string, drawing: TerminalDrawing): void => { drawings.set(termId, drawing); };
const drawn = new Set<() => void>();
/** One of them was drawn at another size. */
export const onTerminalDrawn = (tell: () => void): (() => void) => { drawn.add(tell); return () => { drawn.delete(tell); }; };
function drawnAt(termId: string, cols: number, rows: number): void {
  const { said, sizes } = terminalDrawing(termId);
  if (sizes.at(-1)?.[2] === said) sizes.pop();
  sizes.push([cols, rows, said]);
  if (sizes.length > SIZES_KEPT) sizes.shift();
  for (const tell of drawn) tell();
}
/** The sizes that a replay this long was drawn at. */
function sizesOf(drawing: TerminalDrawing, length: number): DrawnSize[] {
  // Shorter than what the Host keeps, it is all that the shell ever said.
  const gone = length < REPLAY_BYTES ? 0 : Math.max(0, drawing.said - length);
  drawing.said = gone + length;
  return drawing.sizes
    .map(([cols, rows], i, all) => ({ cols, rows, until: Math.min(length, i + 1 < all.length ? all[i + 1]![2] - gone : length) }))
    .filter(({ until }, i, all) => until > (all[i - 1]?.until ?? 0) || i === all.length - 1);
}
function joined(chunks: readonly string[]): Uint8Array {
  const parts = chunks.map(base64ToBytes), all = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}
/** Terminals on their way to another window. Two that show the same shell would both answer what a program asks its terminal. */
const leaving = new Set<string>();
export function terminalLeaves(termId: string, leaves: boolean): void {
  if (leaves) leaving.add(termId); else leaving.delete(termId);
}

/**
 * The Host packs a replay while the shell goes on. Of what came live since the
 * page asked for it, this is what the replay hasn't got: it begins with the
 * replay's last chunks. `twice`: the replay's last chunk still comes live, too.
 */
export function missedOutput(replay: readonly string[], live: readonly string[]): { missed: string[]; twice: string | null } {
  for (let held = Math.min(live.length, replay.length); held > 0; held -= 1) {
    if (live.slice(0, held).every((chunk, i) => chunk === replay[replay.length - held + i])) return { missed: live.slice(held), twice: null };
  }
  const before = replay.length - 1 - live.length;
  if (live.length > 0 && before >= 0 && live.every((chunk, i) => chunk === replay[before + i])) return { missed: [], twice: replay.at(-1)! };
  return { missed: [...live], twice: null };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The Workbench terminal wire — the raw-stream exception of the UI Operation
 * Layer (proposal §4.1, inventory §3): `term:input`, `term:resize`, and
 * `term:replay-request` are per-keystroke/byte traffic and keep their direct
 * `ws.send` here. The one-shot lifecycle commands do NOT go through this
 * module: `spawn` dispatches the `term.spawn` operation via the `dispatch`
 * the caller injects (App's Sheet renderTab), and `term.close` is dispatched
 * by the Sheet tab-close path in use-workbench — see operations/terminal.ts
 * for the boundary rationale.
 */
export function makeWorkbenchWire(
  ws: GianWs,
  termId: string,
  options: {
    cwd?: string;
    shell?: string;
    target?: { kind: 'agent_cli'; agent_id: string; action?: 'login' };
  } = {},
  dispatch?: OperationDispatcher['dispatch'],
): TerminalWire {
  let deferredSpawn: { cols: number; rows: number } | null = null;
  /** What comes while a replay is on its way. It belongs behind it. */
  let live: string[] | null = null;
  let twice: string | null = null;

  const dispatchSpawn = (cols: number, rows: number): void => {
    if (!dispatch) return;
    dispatch('term.spawn', {
      termId,
      cols,
      rows,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.shell ? { shell: options.shell } : {}),
      ...(options.target ? { target: options.target } : {}),
    });
  };

  return {
    sendInput(bytes) {
      if (leaving.has(termId)) return;
      ws.send({ type: 'term:input', term_id: termId, data: bytesToBase64(bytes) });
    },
    sendResize(cols, rows) {
      drawnAt(termId, cols, rows);
      ws.send({ type: 'term:resize', term_id: termId, cols, rows });
    },
    requestReplay() {
      live = [];
      ws.send({ type: 'term:replay-request', term_id: termId });
    },
    // Only present when the caller injected the dispatcher — Terminal.tsx
    // falls back to requestReplay for a replay-only wire, as before.
    ...(dispatch ? {
      spawn(cols: number, rows: number) {
        // Spawn is not replay-safe: retrying an uncertain request would kill
        // and replace an existing PTY. If this tab mounts before the socket's
        // first authoritative snapshot, delay the *known-unsent* request and
        // issue it once the generation becomes ready.
        if (ws.getState() !== 'open') {
          deferredSpawn = { cols, rows };
          return;
        }
        dispatchSpawn(cols, rows);
      },
    } : {}),
    subscribe(handlers) {
      const offMessage = ws.onMessage(message => {
        if (message.type === 'term:output' && message.term_id === termId) {
          const again = message.data === twice;
          twice = null;
          if (again) return;
          if (live) { live.push(message.data); return; }
          const bytes = base64ToBytes(message.data);
          terminalDrawing(termId).said += bytes.length;
          handlers.onChunk(bytes);
        } else if (message.type === 'term:replay' && message.term_id === termId) {
          const rest = missedOutput(message.chunks, live ?? []);
          live = null;
          twice = rest.twice;
          const said = joined([...message.chunks, ...rest.missed]);
          handlers.onReplay(said, {
            alive: message.alive,
            code: message.code,
            signal: message.signal,
          }, sizesOf(terminalDrawing(termId), said.length));
        } else if (message.type === 'term:exited' && message.term_id === termId) {
          handlers.onExit?.(message.code, message.signal);
        }
      });
      // Terminal mounts issue one explicit initial replay (or spawn) after
      // subscribing. On every *subsequent* ready generation, request the
      // server buffer again so output produced during the disconnect window
      // is recovered. onState fires immediately, which lets us distinguish
      // the initial readiness from a later reconnect without duplicating the
      // component's first request.
      let hasReachedReady = false;
      const offState = ws.onState(state => {
        if (state !== 'open') return;
        if (deferredSpawn) {
          const pending = deferredSpawn;
          deferredSpawn = null;
          dispatchSpawn(pending.cols, pending.rows);
          hasReachedReady = true;
          return;
        }
        if (!hasReachedReady) {
          hasReachedReady = true;
          return;
        }
        live = [];
        ws.send({ type: 'term:replay-request', term_id: termId });
      });
      return () => {
        offMessage();
        offState();
      };
    },
  };
}
