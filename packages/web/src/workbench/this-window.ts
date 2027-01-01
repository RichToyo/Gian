/**
 * This page's window among Gian's others (v0.8.8, only in the desktop app). A
 * tab can have a window of its own: a small one, with tabs, what belongs to them
 * and Panel 2. The rest is the main window's: the rail, the sidebar and the
 * pages. The pages ask each other through the main process (shared/windows.ts);
 * App.tsx says what each question means (`WindowAnswers`).
 *
 * Without the desktop app, and in an older one, there is one window, and nothing
 * here does anything.
 */
import type { GianTabDragApi, GianTerminal, GianWindowInfo, GianWindowsApi } from '@gian/shared';
import type { AppCommand } from '../shortcut-prefs.js';
import type { RowPlace } from './guest-tab.js';

const api: GianWindowsApi | undefined = globalThis.window?.gianDesktop?.windows;

export const SMALL = api?.small === true;
/** How the others call this window. */
export const HERE = api?.id ?? '';
/** A tab can get a window of its own. */
export const HAS_WINDOWS = api !== undefined;
/** What follows a tab beyond the window's edge. */
export const windowDrag: GianTabDragApi | undefined = api?.drag;
/** What would open beside a tab of a small window becomes a tab there (question 156). */
export const ONE_PANE = SMALL;

const LAYOUTS = 'gian.window:';
/** Where the tabs of a small window are kept; the main one's are where they always were. */
export const smallLayoutKey = SMALL ? LAYOUTS + api!.id : null;
/** Where this window keeps something of its own; the main one's is where it always was. */
export const keyHere = (key: string): string => (SMALL ? `${smallLayoutKey}:${key}` : key);

// ─── The other windows ─────────────────────────────────────────────────────

let others: readonly GianWindowInfo[] = [];
/** Tabs that are on their way here. The window they come from still has them for a moment. */
const coming = new Set<string>();
const inWords = (windows: readonly GianWindowInfo[]) => JSON.stringify([...windows].sort((a, b) => (a.id < b.id ? -1 : 1)));
const know = (windows: readonly GianWindowInfo[]) => {
  const now = windows.filter(({ id }) => id !== api?.id);
  for (const tab of coming) if (!now.some(({ tabs }) => tabs.includes(tab))) coming.delete(tab);
  // Most often it is this window that has changed: nothing is drawn again for that.
  if (inWords(now) === inWords(others)) return;
  others = now;
  for (const tell of listening) tell();
};
const listening = new Set<() => void>();
export const onOthers = (tell: () => void): (() => void) => { listening.add(tell); return () => { listening.delete(tell); }; };
export const otherWindows = (): readonly GianWindowInfo[] => others;
export const expectTab = (tab: string): void => { coming.add(tab); };

/** The other window that has this tab (`tabKey`). */
export const windowWith = (tab: string): string | null => (coming.has(tab) ? null : others.find(({ tabs }) => tabs.includes(tab))?.id ?? null);

/** Asks another window's page, and brings that window to the front unless it is `quiet`. Null: nobody answered. */
export const askWindow = async (to: 'main' | 'new' | (string & {}), what: keyof WindowAnswers, args: unknown[] = [], how?: Parameters<GianWindowsApi['ask']>[3]): Promise<unknown> =>
  (await api?.ask(to, what, args, how).catch(() => null)) ?? null;
/** Asks another window for one of its tabs, for a place in a row of this one. */
export const askForTab = (window: string, tab: string, at: RowPlace): Promise<unknown> => askWindow(window, 'give', [tab, api?.id, at], { quiet: true });
/** What belongs into the main window: it comes to the front, or back. */
export const askMain = (what: keyof WindowAnswers, ...args: unknown[]): void => { void askWindow('main', what, args); };

/** A small window that is still to come back after a start has this tab: it isn't free to open by itself. */
export const comesWith = (tab: string): boolean => others.some(({ id, small, tabs }) => small && tabs.length === 0 && keptTabs(id).includes(tab));
function keptTabs(window: string): readonly string[] {
  try { return (JSON.parse(localStorage.getItem(LAYOUTS + window) ?? '{}') as { keys?: string[] }).keys ?? []; } catch { return []; }
}

// ─── What the others ask this one ──────────────────────────────────────────

/** What became of a tab that was to go: it `stays` when something in it would be lost, `failed` when the other window didn't take it. */
export type Moved = 'moved' | 'stays' | 'failed';

/** By name what a page answers. Another version's page may know less: then the answer is null. */
export interface WindowAnswers {
  /** This tab is this window's from now on, `at` a place in the row that is on the screen (`RowPlace`). Once it is drawn: where it stands in the window. */
  take(tab: unknown, at?: unknown): Promise<{ x: number; y: number; width: number } | false>;
  /** One of its tabs moves to that window. */
  give(tab: unknown, to: unknown, at: unknown): Promise<Moved>;
  /** A tab that somebody drags is over this window (`Guest`), or has left it (null): its place in the row there, if it is over one. */
  visit(guest: unknown): RowPlace | null;
  /** The tab that was dragged out of this window isn't any more. */
  dragLost(): boolean;
  /** A press has brought this window to the front. Whether it is on a tab: then the pointer may drag that, until it was let go (null). */
  press(at: unknown): boolean;
  /** These terminals are this window's from now on. `inFront`: Panel 2 shows them first. */
  terminals(given: unknown, inFront: unknown): Promise<boolean>;
  /** Its terminals of this session go to that window. */
  giveTerminals(session: unknown, to: unknown): Promise<boolean>;
  /** Shows one of its tabs, at what was asked for in it. */
  open(ref: unknown, asked: unknown): boolean;
  /** Shows a session that is one of its tabs, at a place in it. */
  session(request: unknown, focus: unknown): boolean;
  /** A page of the main window. */
  page(ref: unknown): boolean;
  settings(link: unknown): boolean;
  signIn(agentId: unknown): boolean;
  setting(key: unknown, anchorId: unknown): boolean;
  /** What somebody picked in the search of a small window. */
  found(result: unknown): boolean;
  view(view: unknown): boolean;
  command(command: unknown): boolean;
  /** The window closes: so do its tabs, which may ask first. */
  close(): boolean;
}

let answers: WindowAnswers | null = null;
let early: Array<() => void> = [];
function heard(id: number, what: string, args: unknown[]): void {
  if (!answers) { early.push(() => heard(id, what, args)); return; }
  const answer = Object.hasOwn(answers, what) ? answers[what as keyof WindowAnswers] as (...args: unknown[]) => unknown : null;
  void Promise.resolve().then(() => answer?.(...args) ?? null)
    .catch(error => { console.error('[windows]', what, error); return null; })
    .then(value => { api!.answer(id, value); });
}
/** From now on these are the answers, also to what was asked before. */
export function answerWindows(next: WindowAnswers): void {
  answers = next;
  const waiting = early;
  early = [];
  for (const ask of waiting) ask();
}

/** Once the page knows the other windows. `asked`: false for a small one that
 *  nobody waits for: it shows what it had, if there is something left of it.
 *  `terminals`: what the window had before the page was loaded. */
export const knowsWindows: Promise<{ asked: boolean; terminals: readonly GianTerminal[] }> = !api ? Promise.resolve({ asked: false, terminals: [] }) : (() => {
  api.onChanged(know);
  // How its terminals are drawn by then.
  window.addEventListener('pagehide', () => { report(); });
  return api.listen(heard).then(known => {
    know(known?.windows ?? []);
    if (known && !SMALL) forgetGone(new Set(known.windows.map(({ id }) => id)));
    return { asked: known?.asked === true, terminals: known?.terminals ?? [] };
  }, () => ({ asked: false, terminals: [] }));
})();

/** What a small window kept that was closed, or that the desktop app has lost, is gone. */
function forgetGone(there: ReadonlySet<string>): void {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(LAYOUTS) && !there.has(key.split(':')[1]!)) localStorage.removeItem(key);
  } catch { /* No storage: nothing was kept. */ }
}

/** What the window's tabs are, what it is called, and its terminals as they are then. */
export function reportTabs(tabs: string[], name: string | null, terminals: () => GianTerminal[]): void {
  report = () => { api?.report(tabs, name, terminals()); };
  report();
}
let report = () => {};
export const reportAgain = (): void => { report(); };
/**
 * The last tab of a small window is gone, and the window with it. What was sent
 * from it may still be on its way (`busy`): until it has been quiet for a
 * moment the page works on, out of sight.
 */
export async function closeSmall(busy: () => boolean = () => false): Promise<void> {
  if (!SMALL) return;
  report();
  api!.close(true);
  for (let quiet = 0; quiet < 3; quiet = busy() ? 0 : quiet + 1) await new Promise(resolve => { setTimeout(resolve, 60); });
  api!.close(false);
}

// ─── What the keys and the search of a small window do ─────────────────────

const OF_MAIN: ReadonlySet<AppCommand> = new Set<AppCommand>(['app.settings', 'session.new', 'channel.create']);
const OF_NONE: ReadonlySet<AppCommand> = new Set<AppCommand>(['layout.toggleSidebar']);
/** Where a command is carried out that somebody gives in this window (question 155). */
export const placeOfCommand = (command: AppCommand): 'here' | 'main' | 'none' => (
  !SMALL ? 'here' : OF_MAIN.has(command) ? 'main' : OF_NONE.has(command) ? 'none' : 'here');
