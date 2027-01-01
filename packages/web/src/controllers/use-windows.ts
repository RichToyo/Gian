/**
 * Gian's windows (v0.8.8): how a tab gets a window of its own, and what the
 * window of a page does for the others (workbench/this-window.ts has the way
 * between them).
 *
 * A tab moves in one piece, by its menu or dragged (tab-drag.ts of the desktop
 * app follows the pointer outside). The old window packs what it has of it
 * (carry.ts) and keeps the tab, not to be typed into, until the new one has
 * drawn it. If that doesn't happen, the tab is still where it was.
 *
 * A window made for a tab whose terminal goes along shows both, as the old one
 * did, and is as wide as both (question 170). In a window that was there
 * already Panel 2 stays as it is.
 */
import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { SheetTab } from '../components/sheet-model.js';
import type { Beyond } from '../components/shell/useTabDrag.js';
import { openConversationAt, type HostConversationsRuntime } from '../conversations/HostConversations.js';
import type { RightPane } from '../conversations/ConversationView.js';
import { setBotPlace, takeBotPlace, type BotPlace } from '../botsv8/bot-side.js';
import { setBotWorker } from '../botsv8/bot-worker.js';
import { toast } from '../feedback.js';
import type { Visits } from '../nav/nav-model.js';
import { APP_COMMANDS, type AppCommand } from '../shortcut-prefs.js';
import type { GianTerminal, SearchResult } from '@gian/shared';
import { packTab, unpackTab, type Packed } from '../workbench/carry.js';
import { setTabDirty, tabIsFixed } from '../workbench/dirty-tabs.js';
import { findTab, moveTab, readPage, tabKey, takeOut, type Tab, type TabRef } from '../workbench/model.js';
import { firstPressAt, type Place } from '../workbench/first-press.js';
import { guestAt, type Guest, type RowPlace } from '../workbench/guest-tab.js';
import { SMALL, answerWindows, askForTab, askWindow, closeSmall, expectTab, knowsWindows, windowDrag, windowWith, type Moved } from '../workbench/this-window.js';
import type { IdeLayoutController } from '../workbench/use-ide-layout.js';
import type { TerminalMoves } from './use-terminals.js';
import { VIEWS, isElsewhere, viewOf, type PageKind, type ViewId } from '../workbench/views.js';
import type { PlanLifecycleState } from '../transcript/apply.js';

/** Where a session or a bot's new session starts. */
export interface NewSessionStart { workspaceId?: string | null; text?: string; agentId?: string | null }
/** What was asked for in a tab that another window has. */
export interface Asked {
  /** A bot's DM at what a notification is about. */
  landing?: 'turn-completed' | 'approval' | 'question' | 'error';
  start?: NewSessionStart;
  pane?: RightPane;
  entryId?: string;
  question?: boolean;
  bot?: BotPlace & { worker: string | null };
}

/** A tab on its way to another window. */
interface Parcel {
  ref: TabRef;
  kept: Packed;
  visits: Visits;
  /** An archived session, open to read. */
  archived: boolean;
  /** The document of a `doc` tab. */
  sheet?: SheetTab;
  plan?: PlanLifecycleState;
  terminals?: GianTerminal[];
  /** How wide Panel 2 has to be there to show them as here. */
  panel?: number;
}

interface AppForWindows {
  ide: IdeLayoutController;
  nav: { visits(tab: string): Visits; bring(visits: Visits): void; closed(): void; intent(): void };
  conversations: HostConversationsRuntime | null;
  t(key: string): string;
  /** What was set for the tab that opens next, once. */
  asked: { current: Asked };
  documents: { find(id: string): SheetTab | undefined; add(document: SheetTab): void; close(id: string): void };
  plans: { of(sessionId: string): PlanLifecycleState | undefined; set(sessionId: string, plan: PlanLifecycleState): void };
  terminals: TerminalMoves;
  /** In Panel 2. */
  showTerminal(): void;
  isArchived(sessionId: string): boolean;
  /** Its session is being made. */
  isStarting(tab: Tab): boolean;
  readArchived(sessionId: string): void;
  openSession(request: { sessionId: string }, focus?: object): void;
  land(channelId: string, landing: NonNullable<Asked['landing']>): void;
  startSession(start: NewSessionStart): void;
  openSettings(link?: string): void;
  openSignIn(agentId: string): void;
  openSetting(key: string, anchorId: string | null): void;
  openFound(result: SearchResult): void;
  openPage(ref: Exclude<ReturnType<typeof readPage>, null | { kind: 'settings' }>): void;
  command(command: AppCommand): void;
  tabCommand(action: 'new' | 'reopen'): void;
  closeTabs(tabs: Tab[]): void;
  /** Something is on its way to the Host. */
  busy(): boolean;
}

const BUSY = '[aria-busy="true"], [data-testid="sheet-loading"]';
const pageOf = (id: string) => [...document.querySelectorAll<HTMLElement>('[data-tab-page]')].find(page => page.dataset.tabPage === id);
/** Until the tab's page is there with what it shows, or for so long. A page that still waits for the Host then says so itself. */
async function drawn(id: string, limit = 3_000): Promise<void> {
  const until = performance.now() + limit;
  const ready = () => {
    const page = pageOf(id);
    return !!page && !page.querySelector(BUSY) && (!!page.textContent?.trim() || !!page.querySelector('img, input, canvas'));
  };
  while (!ready() && performance.now() < until) await new Promise(resolve => { setTimeout(resolve, 16); });
}

export function useWindows(app: AppForWindows) {
  const now = useRef(app);
  now.current = app;
  const moving = useRef(new Set<string>());

  /** The tab goes into another window, or into a new one. `at`: a place in the row there. */
  const moveTo = useRef(async ({ id, ref }: Tab, to: string, at?: unknown): Promise<Moved | null> => {
    const { ide, nav, documents, plans, terminals, isArchived, isStarting } = now.current;
    if (moving.current.has(id)) return null;
    const session = ref.kind === 'chat' || ref.kind === 'panel' ? ref.sessionId : null;
    const archived = session !== null && isArchived(session);
    // What only this page has, and can't give away.
    if (tabIsFixed(id) || isStarting({ id, ref }) || (archived && ref.kind === 'panel') || (ref.kind === 'attachment' && ref.url.startsWith('blob:'))) return 'stays';
    moving.current.add(id);
    // A field that saves when you leave it does so now.
    (document.activeElement as HTMLElement | null)?.blur?.();
    const page = pageOf(id);
    const pane = (page ?? document.querySelector('[data-testid="workbench"]'))?.closest<HTMLElement>('[data-pane-id], .wb-main')?.getBoundingClientRect();
    if (page) page.inert = true;
    const sheet = ref.kind === 'doc' && ref.docId ? documents.find(ref.docId) : undefined;
    const plan = session !== null ? plans.of(session) : undefined;
    const along = session !== null ? terminals.along(session) : [];
    // As wide inside as it is here. A small window draws the line between tab and panel within the panel (--frame-line).
    const panel = along.length > 0 ? (document.querySelector('[data-testid="right-panel"] > .pane-card')?.clientWidth ?? 0) + 1 : 0;
    const parcel: Parcel = {
      ref, archived, kept: packTab(ref), visits: nav.visits(id),
      ...(sheet ? { sheet } : {}), ...(plan ? { plan } : {}), ...(along.length > 0 ? { terminals: along, panel } : {}),
    };
    let taken: unknown = null;
    await terminals.hand(along, async () => {
      taken = await askWindow(to, 'take', [parcel, at], { size: { width: Math.round(pane?.width ?? 0) + panel, height: Math.round(pane?.height ?? 0) } });
      return !!taken;
    });
    moving.current.delete(id);
    if (page) page.inert = false;
    if (!taken) return 'failed';
    if (sheet) documents.close(sheet.id);
    setTabDirty(id, null);
    if (ref.kind === 'bot') takeBotPlace(ref.botId);
    nav.closed();
    ide.updateWorkbench(state => takeOut(state, id), viewOf(ref));
    return 'moved';
  }).current;
  const say = (moved: Moved | null): boolean => {
    if (moved === 'stays' || moved === 'failed') toast({ kind: 'warning', message: now.current.t(moved === 'stays' ? 'tabs.staysHere' : 'tabs.notMoved') });
    return moved === 'moved';
  };
  const openInNewWindow = useRef(async (tab: Tab) => { say(await moveTo(tab, 'new')); }).current;

  /** A tab that is dragged over the window's edge. */
  const dragLost = useRef<(() => void) | null>(null);
  const beyond = useRef((tab: Tab): Beyond | undefined => {
    if (!windowDrag) return undefined;
    const drag = windowDrag;
    let heard = 0;
    return {
      whole: SMALL && smallTabs.current.length === 1,
      start: (held, lost) => { dragLost.current = lost; return drag.start({ ...held, ref: tab.ref }).catch(() => false); },
      picture: ghost => {
        const { x, y, width, height } = ghost.getBoundingClientRect();
        return drag.picture({ x, y, width, height, radius: parseFloat(getComputedStyle(ghost).borderRadius) || 0 }).catch(() => false);
      },
      sign: () => {
        const at = performance.now();
        if (at - heard < 250) return;
        heard = at;
        drag.sign();
      },
      back: () => { drag.back(); },
      drop: async () => {
        let moved = false;
        try {
          const to = await drag.drop().catch(() => null);
          // It may have been closed on the way.
          const there = to && findTab(now.current.ide.layoutRef.current.views[viewOf(tab.ref)], tab.id);
          if (there) moved = say(await moveTo(there.tab, to.to, to.at));
        } finally { drag.end(moved); }
      },
      end: () => { drag.end(false); },
    };
  }).current;

  /** The tab is in another window: that one shows it, at what was asked for here, or it comes here (`at`). */
  const showThere = useRef((window: string, ref: TabRef, at?: RowPlace) => {
    if (at) {
      now.current.asked.current = {};
      void askForTab(window, tabKey(ref), at).then(moved => {
        if (moved === null && windowWith(tabKey(ref)) === null) now.current.ide.take(ref, at);
        else say(moved as Moved | null ?? 'failed');
      });
      return;
    }
    // What opens a bot's page may say right after it at what.
    void Promise.resolve().then(async () => {
      const { asked, conversations } = now.current;
      const wanted: Asked = { ...asked.current };
      asked.current = {};
      if (ref.kind === 'conversation' && conversations) {
        const pane = conversations.takePane(ref.channelId), entryId = conversations.takeEntry(ref.channelId);
        if (pane !== undefined) wanted.pane = pane;
        if (entryId) wanted.entryId = entryId;
        if (conversations.takeQuestion(ref.channelId)) wanted.question = true;
      }
      if (ref.kind === 'bot') wanted.bot = takeBotPlace(ref.botId);
      const shown = await askWindow(window, 'open', [ref, wanted]);
      // That window was closed just now.
      if (shown === null && windowWith(tabKey(ref)) === null) openAt(ref, wanted);
    });
  }).current;

  /** Shows a tab here, at a place in it. */
  function openAt(ref: TabRef, wanted: Asked): void {
    const { ide, conversations, land, startSession } = now.current;
    if (ref.kind === 'new-chat') { startSession(wanted.start ?? {}); return; }
    if (ref.kind === 'bot' && wanted.bot) { setBotPlace(ref.botId, wanted.bot); setBotWorker(ref.botId, wanted.bot.worker); }
    if (ref.kind === 'conversation' && conversations) {
      if (wanted.landing) land(ref.channelId, wanted.landing);
      if (wanted.pane !== undefined) conversations.requestPane(ref.channelId, wanted.pane);
      if (wanted.entryId) openConversationAt(conversations, ref.channelId, { rootId: null, entryId: wanted.entryId });
      if (wanted.question) conversations.requestQuestion(ref.channelId);
    }
    ide.open(ref, {}, {});
  }

  /** The desktop app hears first which terminals there are: this page forgets them right after. */
  const leave = useRef(() => { void now.current.terminals.leave(); void closeSmall(() => now.current.busy()); }).current;
  const tabs = app.ide.layout.views.bots.panes.flatMap(pane => pane.tabs);
  const smallTabs = useRef(tabs);
  smallTabs.current = tabs;
  useEffect(() => answerWindows({
    take: async (given, at) => {
      const { ref, kept, visits, archived, sheet, plan, terminals, panel } = given as Parcel;
      const { ide, nav, documents, plans, readArchived } = now.current;
      const id = tabKey(ref), isNew = SMALL && smallTabs.current.length === 0;
      expectTab(id);
      unpackTab(ref, kept);
      if (sheet) documents.add(sheet);
      if (plan && 'sessionId' in ref) plans.set(ref.sessionId, plan);
      nav.bring(visits);
      const place = at as RowPlace | undefined, looked = archived && ref.kind === 'chat', inRow = !isElsewhere(ide.layoutRef.current, ref);
      if (looked) readArchived(ref.sessionId); else ide.take(ref, place);
      guestAt(null);
      await drawn(id);
      // An archived session is looked up first, and its tab came after the one in front.
      if (looked && place) flushSync(() => { ide.updateWorkbench(state => moveTab(state, id, inRow ? place.paneId : state.focusedPaneId, inRow ? place.index : undefined), viewOf(ref)); });
      const here = findTab(ide.layoutRef.current.views[viewOf(ref)], id) !== null;
      if (!here) return false;
      if (now.current.terminals.take(terminals, true) && isNew) {
        flushSync(() => { if (panel) ide.setRightWidth(panel); now.current.showTerminal(); });
      }
      ide.store();
      const { x = 0, y = 0, width = 0 } = [...document.querySelectorAll<HTMLElement>('[data-testid="window-tabs"] [data-tab-id]')].find(tab => tab.dataset.tabId === id)?.getBoundingClientRect() ?? {};
      return { x, y, width };
    },
    give: async (key, to, at) => {
      const found = VIEWS.map(view => findTab(now.current.ide.layoutRef.current.views[view], String(key))).find(tab => tab !== null);
      return found ? await moveTo(found.tab, String(to), at) ?? 'stays' : 'failed';
    },
    visit: guest => guestAt(guest as Guest | null),
    dragLost: () => { dragLost.current?.(); return true; },
    press: at => firstPressAt(at as Place | null),
    // After what the window had itself.
    terminals: async (given, inFront) => { await knowsWindows; return now.current.terminals.take(given, inFront === true); },
    giveTerminals: async (session, to) => { await knowsWindows; return now.current.terminals.give(String(session), String(to)); },
    open: (ref, asked) => { now.current.nav.intent(); openAt(ref as TabRef, asked as Asked); return true; },
    session: (request, focus) => { now.current.nav.intent(); now.current.openSession(request as { sessionId: string }, focus as object | undefined); return true; },
    page: given => {
      const { ide, nav, openPage, openSettings } = now.current;
      const ref = readPage(typeof given === 'string' ? { kind: given } : given);
      if (!ref) return false;
      nav.intent();
      if (ref.kind === 'settings') openSettings();
      else if (typeof given === 'string') ide.showPage(given as PageKind);
      else openPage(ref);
      return true;
    },
    settings: link => { now.current.nav.intent(); now.current.openSettings(typeof link === 'string' ? link : undefined); return true; },
    signIn: agentId => { now.current.nav.intent(); now.current.openSignIn(String(agentId)); return true; },
    setting: (key, anchorId) => { now.current.nav.intent(); now.current.openSetting(String(key), typeof anchorId === 'string' ? anchorId : null); return true; },
    found: result => { now.current.nav.intent(); now.current.openFound(result as SearchResult); return true; },
    view: view => {
      if (!VIEWS.includes(view as ViewId)) return false;
      now.current.nav.intent();
      now.current.ide.showView(view as ViewId);
      return true;
    },
    command: command => {
      now.current.nav.intent();
      if (command === 'tab.new' || command === 'tab.reopen') now.current.tabCommand(command === 'tab.new' ? 'new' : 'reopen');
      else if (APP_COMMANDS.includes(command as AppCommand)) now.current.command(command as AppCommand);
      else return false;
      return true;
    },
    close: () => {
      // After the answer: an unsaved file asks first, and that takes as long as it takes.
      setTimeout(() => {
        if (smallTabs.current.length > 0) now.current.closeTabs(smallTabs.current); else leave();
      });
      return true;
    },
  }), []);

  // A small window goes with its last tab.
  const had = useRef(false);
  const empty = SMALL && tabs.length === 0;
  useEffect(() => {
    if (!SMALL) return;
    if (!empty) had.current = true;
    else if (had.current) leave();
  }, [empty, leave]);

  return { openInNewWindow, beyond, showThere };
}
