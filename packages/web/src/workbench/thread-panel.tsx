/**
 * Panel 2's Thread view (the right tools panel, beside Browser and
 * Terminal). A conversation that opens a thread — a 0.7.4 channel or DM, or
 * a 0.7.3 bot conversation — owns the view: it renders its thread pane into
 * Panel 2 through a portal (keeping its own context: store, decisions,
 * composer), so the conversation's Status sidebar never changes width when a
 * thread opens or closes.
 *
 * One thread at a time: a second opener takes the view over and the first
 * one's thread closes. Closing the thread closes Panel 2; switching Panel 2
 * to another tool (or closing it) closes the thread. The view is never
 * restored after a restart (the layout drops it).
 *
 * Without a provider (a conversation rendered on its own), there is no
 * Panel 2: conversations show the thread beside them, as before.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './thread-panel.css';

export interface ThreadPanel {
  /** Panel 2's thread host, while Panel 2 shows the Thread view. */
  host: HTMLElement | null;
  /** The conversation the Thread view belongs to. */
  owner: string | null;
  /** Shows `owner`'s thread in Panel 2; `close` ends it when another takes over or Panel 2 leaves it. */
  open(owner: string, close: () => void): void;
  /** `owner`'s thread closed: Panel 2 closes too. */
  close(owner: string): void;
}

export const ThreadPanelContext = createContext<ThreadPanel | null>(null);

export const useThreadPanel = (): ThreadPanel | null => useContext(ThreadPanelContext);

/** App's side: the Thread view's state. `view` is Panel 2's current view. */
export function useThreadPanelState(view: string | null, setView: (view: 'thread' | null) => void): {
  panel: ThreadPanel;
  setHost: (element: HTMLElement | null) => void;
  /** Whether a thread is open (the rail shows the Thread view's button). */
  open: boolean;
} {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [owner, setOwner] = useState<{ key: string; close: () => void } | null>(null);
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const viewRef = useRef(view);
  viewRef.current = view;
  const setViewRef = useRef(setView);
  setViewRef.current = setView;

  // Panel 2 left the Thread view (another tool, or closed): the thread ends.
  const previousView = useRef(view);
  useEffect(() => {
    const was = previousView.current;
    previousView.current = view;
    if (was === 'thread' && view !== 'thread' && ownerRef.current) {
      const ended = ownerRef.current;
      setOwner(null);
      ended.close();
    }
  }, [view]);

  const open = useCallback((key: string, close: () => void) => {
    const current = ownerRef.current;
    if (current && current.key !== key) current.close();
    if (!current || current.key !== key || current.close !== close) setOwner({ key, close });
    if (viewRef.current !== 'thread') setViewRef.current('thread');
  }, []);
  const closeOwner = useCallback((key: string) => {
    if (ownerRef.current?.key !== key) return;
    setOwner(null);
    if (viewRef.current === 'thread') setViewRef.current(null);
  }, []);

  const panel = useMemo<ThreadPanel>(() => ({
    host: view === 'thread' ? host : null,
    owner: owner?.key ?? null,
    open,
    close: closeOwner,
  }), [view, host, owner, open, closeOwner]);
  return { panel, setHost, open: owner !== null };
}

/** Renders `children` into Panel 2 while `owner` holds the Thread view. */
export function ThreadPanelPortal({ owner, children }: { owner: string; children: ReactNode }) {
  const panel = useThreadPanel();
  if (!panel?.host || panel.owner !== owner) return null;
  return createPortal(children, panel.host);
}

/**
 * A conversation's side: while `open`, it owns Panel 2's Thread view
 * (`onClosed` runs when another conversation or tool takes Panel 2).
 * Returns whether the thread goes to Panel 2 (else: show it inline).
 */
export function useThreadInPanel(owner: string, open: boolean, onClosed: () => void): boolean {
  const panel = useThreadPanel();
  const closed = useRef(onClosed);
  closed.current = onClosed;
  const close = useCallback(() => closed.current(), []);
  useEffect(() => {
    if (!panel) return;
    if (open) panel.open(owner, close);
    else panel.close(owner);
  }, [panel?.open, panel?.close, owner, open, close]); // eslint-disable-line react-hooks/exhaustive-deps
  // Unmounted with a thread open: give Panel 2 back.
  useEffect(() => () => { panel?.close(owner); }, [panel?.close, owner]); // eslint-disable-line react-hooks/exhaustive-deps
  return panel !== null;
}

/** Panel 2's Thread view body: the host the owner's thread renders into. */
export function ThreadPanelHost({ setHost, hidden }: { setHost: (element: HTMLElement | null) => void; hidden: boolean }) {
  return <section className="thread-panel" ref={setHost} hidden={hidden} data-testid="thread-panel" />;
}

/** A thread shown in Panel 2 while mounted (`onClosed`: Panel 2 left it). */
export function ThreadInPanel({ owner, open, onClosed, children }: { owner: string; open: boolean; onClosed: () => void; children: ReactNode }) {
  useThreadInPanel(owner, open, onClosed);
  return <ThreadPanelPortal owner={owner}>{children}</ThreadPanelPortal>;
}
