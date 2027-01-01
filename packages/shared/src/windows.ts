/**
 * Gian's windows in the desktop app (v0.8.8): one main window, and small ones
 * that hold tabs taken out of another window.
 */

/** What a terminal has said, in bytes, and how large it was drawn: from which byte on. */
export interface TerminalDrawing {
  said: number;
  sizes: [cols: number, rows: number, from: number][];
}

/** A terminal of Panel 2. Its shell runs in the Host, whichever window shows it. */
export interface GianTerminal {
  id: string;
  name: string;
  /** The session that was in front when it was started. */
  session: string | null;
  drawing: TerminalDrawing;
  /** Where it began, and with which shell. */
  profile?: { cwd?: string; shell?: string };
  /** The one of its window's that is in front among them. */
  front?: true;
}

/** What another page, or another version's, says about its terminals. Each is there once. */
export function readTerminals(given: unknown): GianTerminal[] {
  const ids = new Set<unknown>();
  const text = (value: unknown): value is string => typeof value === 'string' && value !== '';
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  return (Array.isArray(given) ? given as (Partial<GianTerminal> | null)[] : []).flatMap(terminal => {
    if (!terminal || !text(terminal.id) || !text(terminal.name) || ids.has(terminal.id)) return [];
    ids.add(terminal.id);
    const { cwd, shell } = terminal.profile ?? {}, { said, sizes } = terminal.drawing ?? {};
    return [{
      id: terminal.id, name: terminal.name, session: text(terminal.session) ? terminal.session : null,
      drawing: {
        said: count(said) ? said : 0,
        sizes: Array.isArray(sizes) ? sizes.filter(size => Array.isArray(size) && size.length === 3 && size.every(count) && size[0] > 1 && size[1] > 0 && size[0] < 10_000 && size[1] < 10_000) : [],
      },
      profile: { ...(text(cwd) ? { cwd } : {}), ...(text(shell) ? { shell } : {}) },
      ...(terminal.front === true ? { front: true } : {}),
    }];
  });
}

/** One of the windows, as the others know it. */
export interface GianWindowInfo {
  id: string;
  small: boolean;
  /** The keys of its tabs. Empty while its page is loading. */
  tabs: string[];
  /** Those that its Panel 2 has. */
  terminals?: GianTerminal[];
}

/** `window.gianDesktop.windows`. The page's own side of it is web's workbench/this-window.ts. */
export interface GianWindowsApi {
  /** A small window keeps it over restarts. */
  id: string;
  small: boolean;
  /**
   * Asks the page of another window, which comes to the front; `new` makes a
   * small window (`size` in the page's px), `main` the main one if it was closed.
   * `quiet`: it stays where it is. Null: nobody answered, or a new window didn't open.
   */
  ask(to: 'main' | 'new' | (string & {}), what: string, args: unknown[], how?: { size?: { width: number; height: number }; quiet?: boolean }): Promise<unknown>;
  /**
   * The page answers the others from now on. `asked`: one of them waits for it
   * already. `terminals`: its window's, from before the page was loaded, until
   * it reports for the first time. Null for a stranger.
   */
  listen(asked: (id: number, what: string, args: unknown[]) => void): Promise<{ windows: GianWindowInfo[]; asked: boolean; terminals: GianTerminal[] } | null>;
  answer(id: number, value: unknown): void;
  /** All windows, also those that are still to come back after a start. */
  onChanged(listener: (windows: GianWindowInfo[]) => void): () => void;
  /** What this window's tabs are, what the window is called, and which terminals it has. */
  report(tabs: string[], name: string | null, terminals?: GianTerminal[]): void;
  /** A tab is dragged beyond the window's edge. */
  drag: GianTabDragApi;
  /** A small window's last tab is gone. `busy`: the page still finishes something, and calls this again. */
  close(busy?: boolean): void;
}

export interface GianTabPlaces {
  width: number;
  height: number;
  tabs: { x: number; y: number; width: number; height: number }[];
}

/**
 * A tab that leaves its window with the pointer. From `start` to `end` the
 * desktop app follows the pointer: over the tabs of another window it asks that
 * page where the tab would go (`visit`). If it ends the drag itself, it says so
 * (`dragLost`). All in the page's px.
 *
 * In a window that is behind, the first press counts on a tab, if it becomes a
 * drag: the page reports where that can be (`places`), and is asked about the
 * press (`press`). It never hears of a press that is none.
 */
export interface GianTabDragApi {
  /** The pointer is outside; or the window has only this tab and moves itself (`whole`). `hold`: where in the window the pointer took the tab, `grip`: where on it. False: it can't. */
  start(held: { whole: boolean; hold: { x: number; y: number }; grip: { x: number; y: number }; width: number; ref: unknown }): Promise<boolean>;
  /** Where the page draws the tab as it is to be seen outside. True once a picture of it goes with the pointer. */
  picture(part: { x: number; y: number; width: number; height: number; radius: number }): Promise<boolean>;
  /** The page still hears of the pointer. */
  sign(): void;
  /** The pointer is inside again. */
  back(): void;
  /** The button was let go: into which window the tab goes, and what that one's page said about the place. Null: into none. */
  drop(): Promise<{ to: 'new' | (string & {}); at?: unknown } | null>;
  /** Nothing of it is left on the screen after this. */
  end(moved: boolean): void;
  /** Where the page of a window that is behind has tabs that can be taken, and how large the page is. */
  places(report: GianTabPlaces): void;
}
