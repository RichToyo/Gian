import { useEffect, useRef, useState } from 'react';
import { Terminal as Xterm } from '@xterm/xterm';
import type { ITheme } from '@xterm/xterm';
import type { TerminalPreferences } from '@gian/shared';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { handleUrlClick } from '../links/external-link-click.js';
import { hex, onInkChange, readInk } from '../theme-engine/ink.js';
import type { DrawnSize, ExitState, TerminalWire } from './terminal-wire.js';
import {
  applyTerminalPreferences,
  terminalOptionsFromPreferences,
} from '../terminal-preferences.js';

export interface TerminalProps {
  wire: TerminalWire;
  /** Stable key so React unmounts xterm when the terminal id changes. */
  instanceKey: string;
  preferences: TerminalPreferences;
  /** Opens a web link as a conversation's; `alternate` with Cmd. Without it, a new window. */
  onOpenLink?: ((url: string, alternate: boolean) => void) | undefined;
}

/**
 * Whether the terminal's own font is there. xterm measures a letter when it opens, and never again:
 * in the stand-in font, a little wider, the shell hears of a column less than there is room for.
 */
function useFont({ fontFamily, fontSize }: { fontFamily: string; fontSize: number }): boolean {
  const font = `${fontSize}px ${fontFamily}`;
  const [there, setThere] = useState(() => !document.fonts || document.fonts.check(font, 'W'));
  useEffect(() => {
    if (there) return;
    const go = () => setThere(true);
    // A font that doesn't come keeps nobody from the terminal.
    const late = window.setTimeout(go, 1000);
    document.fonts.load(font, 'W').then(go, go);
    return () => clearTimeout(late);
  }, [there, font]);
  return there;
}

/**
 * xterm.js panel — channel-agnostic. The owner picks the wire.
 */
export function Terminal({ wire, instanceKey, preferences, onOpenLink }: TerminalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Xterm | null>(null);
  const refitRef = useRef<(() => void) | null>(null);
  const openLink = useRef(onOpenLink);
  openLink.current = onOpenLink;
  const font = useFont(terminalOptionsFromPreferences(preferences));

  useEffect(() => {
    if (!font || !containerRef.current) return;
    const container = containerRef.current;

    const term = new Xterm({
      ...terminalOptionsFromPreferences(preferences),
      letterSpacing: 0,
      theme: terminalTheme(container),
      minimumContrastRatio: 4.5,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    // The add-on's own way asks for an empty window first, which the Mac app refuses (v0.8.5).
    const links = new WebLinksAddon((event, url) => {
      if (handleUrlClick(event, url)) return;
      if (openLink.current) openLink.current(url, event.metaKey);
      else window.open(url, '_blank', 'noopener,noreferrer');
    });
    term.loadAddon(fit);
    term.loadAddon(links);
    term.open(container);
    terminalRef.current = term;
    // While what the shell has said so far is drawn again. What a program asked
    // its terminal in it was answered long ago, and what comes now belongs behind it.
    let arriving = !wire.spawn;
    let drawing = false;
    let behind: (() => void)[] = [];
    const write = (what: () => void) => { if (arriving) behind.push(what); else what(); };
    if (!arriving) try { fit.fit(); } catch { /* before layout settles */ }

    const stopTheme = onInkChange(() => { term.options.theme = terminalTheme(container); });

    const encoder = new TextEncoder();
    const sendInput = (data: string) => {
      if (arriving) return;
      wire.sendInput(encoder.encode(data));
    };

    const dataDisp = term.onData(data => {
      sendInput(data);
    });

    // De-dup resize events: ResizeObserver fires many times during initial
    // layout settle, and every duplicate {cols,rows} we forward becomes a
    // SIGWINCH that zsh redraws its prompt for — visible as a stack of
    // repeated prompts at the top of the viewport.
    let lastCols = 0;
    let lastRows = 0;
    const pushResize = () => {
      // Out of sight the add-on takes 10 × 5 for the size: the shell would draw its prompt again for that.
      if (arriving || container.getClientRects().length === 0) return;
      try { fit.fit(); } catch { /* before layout settles */ }
      const { cols, rows } = term;
      if (cols > 0 && rows > 0 && (cols !== lastCols || rows !== lastRows)) {
        lastCols = cols;
        lastRows = rows;
        wire.sendResize(cols, rows);
      }
    };
    refitRef.current = pushResize;

    const resizeObserver = new ResizeObserver(() => { pushResize(); });
    resizeObserver.observe(container);
    window.addEventListener('resize', pushResize);

    /** The replay as it was drawn the first time, one size after the other. */
    const draw = (said: Uint8Array, state: ExitState, sizes: DrawnSize[]) => {
      arriving = drawing = true;
      behind = [];
      term.reset();
      let from = 0;
      const next = () => {
        const size = sizes.shift();
        if (size) {
          term.resize(size.cols, size.rows);
          term.write(said.subarray(from, size.until), next);
          from = size.until;
          return;
        }
        if (from < said.length) term.write(said.subarray(from));
        if (!state.alive) writeExitStatus(term, state.code, state.signal);
        term.write('', () => {
          arriving = drawing = false;
          for (const what of behind.splice(0)) write(what);
          pushResize();
        });
      };
      next();
    };

    // Listener first, then spawn (if applicable), then replay request —
    // ordering matters: replay-request response races with the first
    // few bytes from a freshly-spawned PTY, so we want our subscriber
    // attached before either arrives.
    const off = wire.subscribe({
      onChunk: bytes => { write(() => term.write(bytes)); },
      onReplay: (...replay) => { if (drawing) behind = [() => { draw(...replay); }]; else draw(...replay); },
      onExit: (exitCode, signal) => { write(() => { writeExitStatus(term, exitCode, signal); }); },
    });

    // Push initial size up so the spawn (if any) starts at the right
    // geometry, then either spawn or request replay.
    pushResize();
    if (wire.spawn) {
      wire.spawn(term.cols, term.rows);
    } else {
      wire.requestReplay();
    }

    // Layout often hasn't finalized by the time the initial fit() runs —
    // the parent island can still be growing into its flex slot. Force a
    // re-fit a few frames later; pushResize() is idempotent on unchanged
    // {cols,rows} so this is a no-op when the first fit was already right.
    const lateFitTimers: number[] = [];
    const scheduleRefit = (ms: number) => {
      lateFitTimers.push(window.setTimeout(() => pushResize(), ms));
    };
    let refitFrame = requestAnimationFrame(() => {
      refitFrame = requestAnimationFrame(pushResize);
    });
    scheduleRefit(100);
    scheduleRefit(500);

    return () => {
      cancelAnimationFrame(refitFrame);
      for (const id of lateFitTimers) clearTimeout(id);
      dataDisp.dispose();
      resizeObserver.disconnect();
      window.removeEventListener('resize', pushResize);
      stopTheme();
      off();
      // In xterm 5.5.0, open() queues a timer and reset() queues a frame.
      // Both look up viewport.syncScrollArea when they run, after dispose()
      // may have destroyed its renderer. Neither exposes a cancellation handle.
      const { viewport } = (term as Xterm & { _core: { viewport: { syncScrollArea(): void } } })._core;
      viewport.syncScrollArea = () => {};
      term.dispose();
      terminalRef.current = null;
      refitRef.current = null;
      wire.dispose?.();
    };
    // `wire` is recreated on every parent render, so we deliberately
    // ignore it in deps. `instanceKey` signals genuine resource changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instanceKey, font]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    applyTerminalPreferences(term.options, preferences);
    const frame = requestAnimationFrame(() => refitRef.current?.());
    return () => cancelAnimationFrame(frame);
  }, [
    preferences.font_family,
    preferences.font_size,
    preferences.line_height,
    preferences.cursor_style,
    preferences.cursor_blink,
    preferences.scrollback_lines,
  ]);

  return <div className="gian-terminal" ref={containerRef} />;
}

function writeExitStatus(term: Xterm, exitCode: number | null, signal: string | null): void {
  const detail = signal ? `signal ${signal}` : `exit ${exitCode ?? 'unknown'}`;
  term.write(`\r\n[terminal ${detail}]\r\n`);
}

/** The app's colours. The sixteen of the programs stay xterm's own:
 *  `minimumContrastRatio` makes them readable on this ground. */
function terminalTheme(host: HTMLElement): ITheme {
  const { ground, text, quiet, accent } = readInk(host);
  return {
    background: hex(ground),
    foreground: hex(text),
    cursor: hex(accent),
    cursorAccent: hex(ground),
    selectionBackground: hex(accent, 0.3),
    // Quiet lines ("faint", hints of a shell) as quiet as elsewhere.
    brightBlack: hex(quiet),
  };
}
