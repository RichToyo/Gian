/**
 * Gian's own windows (v0.8.8): the one place that knows them, which of them was
 * used last, and whether a message comes from one of them. There is one main
 * window at most, and any number of small ones that hold tabs taken out of it.
 *
 * A web page in the Browser, a small window that a page opened, the screenshot
 * overlay, the menu bar panel and a window whose page isn't Gian's any more are
 * not on this list, or are refused here. Nothing else decides about that.
 */
import { fileURLToPath } from 'node:url';
import type { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import type { GianTerminal } from '@gian/shared';
import type { PageRecovery } from './page-recovery.js';
import type { DesktopRemoteTransport } from './remote-transport.js';

/** Whether an address is one of these files, whatever follows it (`?reason=…`). */
export function isLocalPage(url: string, paths: readonly string[]): boolean {
  if (!url.startsWith('file:')) return false;
  try {
    return paths.includes(fileURLToPath(url));
  } catch {
    return false;
  }
}

export class GianWindow<Target> {
  /** The page is listening: it has asked where to go. */
  ready = false;
  /** The page's document is there, so that it can be ready. */
  documentReady = false;
  /** It answers what the other windows' pages ask (window-asks.ts). */
  listening = false;
  /** The keys of its tabs, as its page has told; null until then. */
  tabs: readonly string[] | null = null;
  /** The terminals of its Panel 2, as its page has told. */
  terminals: GianTerminal[] = [];
  /** Its last tab is gone. The page may still finish something, out of sight. */
  leaving = false;
  /** Where the page shall go. Kept until it says that it went there. */
  pendingTarget: Target | null = null;
  /** Gian is being loaded into the window. */
  loading: Promise<boolean> | null = null;
  recovery: PageRecovery | null = null;
  /** The connections that this window's page opened. They end with it. */
  remoteTransport: DesktopRemoteTransport | null = null;

  /** @param small it holds tabs that were taken out of another window, and nothing else. */
  constructor(readonly id: string, readonly window: BrowserWindow, readonly small = false) {}

  get alive(): boolean {
    return !this.window.isDestroyed() && !this.window.webContents.isDestroyed();
  }

  /** Another page comes, or none: what the last one said doesn't count any more. */
  pageGone(): void {
    this.ready = false;
    this.documentReady = false;
    this.listening = false;
  }

  /** False if there is nobody to tell. */
  send(channel: string, ...args: unknown[]): boolean {
    if (!this.alive) return false;
    this.window.webContents.send(channel, ...args);
    return true;
  }
}

export class GianWindows<Target> {
  /** The one used last comes first. */
  private list: GianWindow<Target>[] = [];
  /** What the main window was still to show when it closed: the next one shows it. */
  private left: Target | null = null;

  /** @param isOwnPage whether an address is one of Gian's own pages. */
  constructor(private readonly isOwnPage: (url: string) => boolean) {}

  /** A window opens: in front, or behind the others when it isn't there to be seen yet. */
  add(gian: GianWindow<Target>, behind = false): void {
    if (!gian.small) {
      gian.pendingTarget ??= this.left;
      this.left = null;
    }
    this.list = behind ? [...this.list, gian] : [gian, ...this.list];
  }

  remove(gian: GianWindow<Target>): void {
    if (!this.list.includes(gian)) return;
    this.list = this.list.filter(other => other !== gian);
    if (!gian.small) this.left = gian.pendingTarget;
  }

  /** The person turned to this window. */
  used(gian: GianWindow<Target>): void {
    if (this.list.includes(gian)) this.list = [gian, ...this.list.filter(other => other !== gian)];
  }

  /** Every window that is there, the one used last first. */
  all(): GianWindow<Target>[] {
    return this.list.filter(gian => gian.alive);
  }

  /** Those that stay: one that is only finishing something is no window any more. */
  open(): GianWindow<Target>[] {
    return this.all().filter(gian => !gian.leaving);
  }

  /** The window used last. */
  front(): GianWindow<Target> | null {
    return this.open()[0] ?? null;
  }

  /** The one with the rail, the sidebar and the pages. */
  main(): GianWindow<Target> | null {
    return this.open().find(gian => !gian.small) ?? null;
  }

  find(id: unknown): GianWindow<Target> | null {
    return this.open().find(gian => gian.id === id) ?? null;
  }

  /** To every window whose page is listening. */
  tell(channel: string, ...args: unknown[]): void {
    for (const gian of this.all()) if (gian.ready) gian.send(channel, ...args);
  }

  /**
   * The window a message comes from. Null for everybody else, and for a page
   * of Gian's own window that isn't Gian's: it left our address, it is a frame
   * within the page, or it has been replaced since (its frame is gone).
   */
  senderOf({ sender, senderFrame }: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): GianWindow<Target> | null {
    const gian = this.all().find(({ window }) => window.webContents === sender);
    if (!gian || !senderFrame || senderFrame !== sender.mainFrame) return null;
    return this.isOwnPage(senderFrame.url) ? gian : null;
  }
}

export interface Caller<Target> {
  gian: GianWindow<Target>;
  window: BrowserWindow;
  /** Whether the page that asked is still there: for an answer that had to wait. */
  stillThere(): boolean;
}

/**
 * How Gian's windows reach this process. Every channel for them is opened here,
 * so none can forget to ask who is calling. Anybody else gets `refused`, and
 * what the channel does isn't even started.
 */
export function gianWindowIpc<Target>(ipc: Pick<IpcMain, 'handle' | 'on'>, windows: GianWindows<Target>) {
  const callerOf = (event: IpcMainEvent | IpcMainInvokeEvent): Caller<Target> | null => {
    const gian = windows.senderOf(event);
    return gian && { gian, window: gian.window, stillThere: () => windows.senderOf(event) === gian };
  };
  return {
    /** `refused` is the answer for a stranger, or a function that throws. */
    handle(channel: string, refused: unknown, answer: (caller: Caller<Target>, ...args: unknown[]) => unknown): void {
      ipc.handle(channel, (event, ...args: unknown[]) => {
        const caller = callerOf(event);
        if (caller) return answer(caller, ...args);
        return typeof refused === 'function' ? refused() : refused;
      });
    },
    /** For what a page has to know before it can go on: it stands still until the answer is there. */
    sync(channel: string, refused: unknown, answer: (caller: Caller<Target>) => unknown): void {
      ipc.on(channel, event => {
        const caller = callerOf(event);
        event.returnValue = caller ? answer(caller) : refused;
      });
    },
    on(channel: string, listener: (caller: Caller<Target>, ...args: unknown[]) => void): void {
      ipc.on(channel, (event, ...args: unknown[]) => {
        const caller = callerOf(event);
        if (caller) listener(caller, ...args);
      });
    },
  };
}

/** The same entry for what only some windows have: another one gets a stranger's answer. */
export function onlyFor<Target>(
  { handle, on }: ReturnType<typeof gianWindowIpc<Target>>, has: (gian: GianWindow<Target>) => boolean,
): Pick<ReturnType<typeof gianWindowIpc<Target>>, 'handle' | 'on'> {
  return {
    handle: (channel, refused, answer) => handle(channel, refused, (caller, ...args) => {
      if (has(caller.gian)) return answer(caller, ...args);
      return typeof refused === 'function' ? refused() : refused;
    }),
    on: (channel, listener) => on(channel, (caller, ...args) => { if (has(caller.gian)) listener(caller, ...args); }),
  };
}
