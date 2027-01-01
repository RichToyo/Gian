/**
 * Terminals that change their window (v0.8.8). A shell runs in the Host and
 * hears nothing of it: the window that gets the terminal draws what the Host
 * has kept of its output and goes on from there, and the other one forgets it.
 *
 * - One window shows it.
 * - The terminal on the screen goes along with the tab of the session that it
 *   was started in.
 * - Opening Terminal in the window that has the session brings the others of it.
 * - A small window that closes gives its terminals to the main one (the desktop
 *   app does that: it knows them from `reportTabs`).
 * - A page that is loaded again, and a new main window, first get back what the
 *   window had (`back`). Until then it starts none and says nothing of its own.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { readTerminals, type GianTerminal } from '@gian/shared';
import type { SheetTab } from '../components/sheet-model.js';
import { setTerminalDrawing, terminalDrawing, terminalLeaves } from '../components/terminal-wire.js';
import { HAS_WINDOWS, HERE, askWindow, knowsWindows, otherWindows } from '../workbench/this-window.js';

const asTerminal = ({ id, name, ofSession, terminalProfile }: SheetTab): GianTerminal => ({
  id, name, session: ofSession ?? null, drawing: terminalDrawing(id), ...(terminalProfile ? { profile: terminalProfile } : {}),
});
const asTab = ({ id, name, session, profile }: GianTerminal): SheetTab => ({
  id, name, group: 'term', kind: 'term', icoKind: 'term', ico: '$', came: true,
  ...(session ? { ofSession: session } : {}), ...(profile ? { terminalProfile: profile } : {}),
});

interface Terminals {
  tabs: SheetTab[];
  /** The one in front among them, and whether Panel 2 shows it. */
  front: string | null;
  shown: boolean;
  /** `front`: this one of them comes to the front, among the terminals. */
  add(tabs: SheetTab[], front: string | null): void;
  /** Without its tab, and without a word to the shell. */
  forget(id: string): void;
}
export type TerminalMoves = ReturnType<typeof useTerminals>;

export function useTerminals(app: Terminals) {
  const now = useRef(app);
  now.current = app;
  const [back, setBack] = useState(!HAS_WINDOWS);
  const isBack = useRef(back);
  const moves = useMemo(() => {
    const all = () => now.current.tabs.filter(tab => tab.kind === 'term');
    /** `give` brings them to another window. If they arrived, this one forgets them. */
    const hand = async (terminals: readonly GianTerminal[], give: () => Promise<boolean>): Promise<boolean> => {
      for (const { id } of terminals) terminalLeaves(id, true);
      const given = await give();
      if (given) flushSync(() => { for (const { id } of terminals) now.current.forget(id); });
      for (const { id } of terminals) terminalLeaves(id, false);
      return given;
    };
    const moves = {
      all: () => all().map((tab): GianTerminal => ({ ...asTerminal(tab), ...(tab.id === now.current.front ? { front: true } : {}) })),
      /** What goes along with the session's tab. */
      along: (session: string) => all().filter(tab => now.current.shown && tab.id === now.current.front && tab.ofSession === session).map(asTerminal),
      hand,
      /** The window closes, and the desktop app gives them to the main one. The page may work on for a while, but not for them. */
      leave: () => hand(all().map(asTerminal), async () => true),
      take(given: unknown, inFront: boolean): boolean {
        const terminals = readTerminals(given), tabs = terminals.map(asTab);
        for (const { id, drawing } of terminals) setTerminalDrawing(id, drawing);
        if (tabs.length > 0) flushSync(() => { now.current.add(tabs, inFront ? (terminals.find(({ front }) => front) ?? terminals[0]!).id : null); });
        return tabs.length > 0;
      },
      /** Another window has the session now, and opens Terminal. */
      give: (session: string, to: string) => {
        const terminals = all().filter(tab => tab.ofSession === session).map(asTerminal);
        return hand(terminals, async () => await askWindow(to, 'terminals', [terminals, true], { quiet: true }) === true);
      },
      /** Terminal is opened here: `open` does it once the session's have come. False: there are none elsewhere. */
      fetch(session: string | null, open: () => void): boolean {
        if (!isBack.current) { void knowsWindows.then(() => { if (!moves.fetch(session, open)) open(); }); return true; }
        const from = otherWindows().filter(({ terminals }) => session !== null && terminals?.some(terminal => terminal.session === session));
        if (from.length === 0) return false;
        void Promise.all(from.map(({ id }) => askWindow(id, 'giveTerminals', [session, HERE], { quiet: true }))).then(open);
        return true;
      },
    };
    return moves;
  }, []);
  useEffect(() => {
    if (!HAS_WINDOWS) return;
    void knowsWindows.then(({ terminals }) => {
      if (isBack.current) return;
      moves.take(terminals, true);
      isBack.current = true;
      setBack(true);
    });
  }, [moves]);
  return useMemo(() => ({ ...moves, back }), [moves, back]);
}
