import { observeBrowserOverlays } from '../controllers/browser-overlays.js';
import { askForElement, forgetElement } from '../controllers/browser-pick.js';
import { twoFramesLater } from '../browser-here.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  DEFAULT_BROWSER_ZOOM_FACTOR,
  MAX_BROWSER_ZOOM_FACTOR,
  MIN_BROWSER_ZOOM_FACTOR,
  stepBrowserZoomFactor,
  type GianBrowserBounds,
  type GianBrowserDownload,
  type GianBrowserDownloadsSnapshot,
  type GianBrowserExtension,
  type GianBrowserExtensionsSnapshot,
  type GianBrowserFindResult,
  type GianBrowserPermissionRequest,
  type GianBrowserPermissionsSnapshot,
  type GianBrowserState,
} from '@gian/shared';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ChevronDown,
  ChevronUp,
  CloudOff,
  CodeXml,
  Copy,
  Download,
  EllipsisVertical,
  ExternalLink,
  FolderOpen,
  Globe,
  ImageDown,
  Laptop,
  Link,
  Lock,
  LockOpen,
  Minus,
  Plus,
  Puzzle,
  RotateCw,
  Scan,
  Search,
  SquareMousePointer,
  TextAlignStart,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import { desktopBridge } from '../desktop-bridge.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import {
  describeBrowserAddress,
  normalizeBrowserAddress,
  type BrowserAddressSecurity,
} from '../presentation/browser-address.js';
import { DEFAULT_BROWSER_TAB_NAME } from '../presentation/browser-tabs.js';
import {
  browserExternalEntityKey,
} from '../operations/browser.js';
import { useOperationDispatch, useOperationPending } from '../operations/use-operations.js';
import { dispatchAttachmentUpload } from '../operations/message.js';
import {
  attachBrowserPageScreenshot,
  attachBrowserPageSnapshot,
  attachBrowserTabReference,
} from '../controllers/browser-panel-context.js';
import {
  copyBrowserPageScreenshot,
  copyBrowserPageUrl,
  systemClipboard,
  type BrowserCopyResult,
} from '../controllers/browser-quick-actions.js';
import { useBrowserTabLifecycle } from '../controllers/browser-tab-registry.js';
import { Alert, Button, EmptyLine, EmptyState, IconButton, Input, LiveInput, named, Switch, tip, tipIfCut, useMenuButton, type MenuEntry } from '../ui/index.js';
import { ToolRow } from './DocParts.js';

const EMPTY_STATE: GianBrowserState = {
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  canOpenExternal: false,
  inspecting: false,
  zoomFactor: DEFAULT_BROWSER_ZOOM_FACTOR,
};

const EMPTY_FIND_RESULT: GianBrowserFindResult = {
  requestId: 0,
  activeMatchOrdinal: 0,
  matches: 0,
  finalUpdate: true,
};

function formatDownloadBytes(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${Math.round(value / 1_024)} KB`;
  return `${(value / 1_048_576).toFixed(1)} MB`;
}

/** The native WebContentsView paints above the DOM and cannot inherit the
 * themed `.browser-viewport` background, so the renderer pushes its computed
 * `--surface` color to the main process. Electron's setBackgroundColor does
 * not parse oklch(), so resolve through a canvas pixel to sRGB rgba(). */
function readSurfaceColor(): string | null {
  const raw = getComputedStyle(document.body).getPropertyValue('--surface').trim();
  if (!raw) return null;
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    && !CSS.supports('color', raw)) return null;
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.fillStyle = raw;
  context.fillRect(0, 0, 1, 1);
  const pixel = context.getImageData(0, 0, 1, 1).data;
  const r = pixel[0] ?? 0;
  const g = pixel[1] ?? 0;
  const b = pixel[2] ?? 0;
  const a = pixel[3] ?? 255;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

const SECURITY_ICON: Record<BrowserAddressSecurity, typeof Lock> = {
  secure: Lock,
  insecure: LockOpen,
  local: Laptop,
  blank: Globe,
};

/** Connection badge at the start of the address field. */
function AddressSecurity({ security }: { security: BrowserAddressSecurity }) {
  const t = useT();
  const Icon = SECURITY_ICON[security];
  const label = t(`browser.address.${security}`);
  return (
    <span className="browser-address-security" data-security={security} role="img" {...named(label)}>
      <Icon aria-hidden />
    </span>
  );
}

/** Resting address: the host in full text colour, the rest softened. The
 *  real input stays underneath (transparent text) so clicking anywhere
 *  focuses it and selects the whole URL for editing. */
function AddressDisplay({ url }: { url: string }) {
  const display = describeBrowserAddress(url);
  if (!display.host && !display.rest) return null;
  return (
    <span className="browser-address-display" aria-hidden data-testid="browser-address-display">
      {display.prefix && <span className="browser-address-soft">{display.prefix}</span>}
      <span className="browser-address-host">{display.host}</span>
      {display.rest && <span className="browser-address-soft">{display.rest}</span>}
    </span>
  );
}

/** Downloads or extensions, between the tools and the page: the page is a native
 *  view that paints over everything, so nothing can lie on it. */
function BrowserList({ title, action, onClose, children }: { title: string; action?: ReactNode; onClose: () => void; children: ReactNode }) {
  const t = useT();
  return (
    <section className="browser-list" aria-label={title}>
      <ToolRow>
        <strong className="tool-title">{title}</strong>
        <span className="tool-gap" />
        {action}
        <IconButton size="composer" icon={<X />} label={t('common.close')} onClick={onClose} />
      </ToolRow>
      <div className="browser-list-rows">{children}</div>
    </section>
  );
}

/** What opens over the page is seen after this many ms at the latest, whether
 *  the picture that stands in for the page is there by then or not. Measured:
 *  40 to 120 ms, more only for a page of noise in the whole window at 2x. */
export const HANDOVER_LIMIT = 130;

/** Focus or pointer in the panel's own controls. The page itself is a native
 *  view: its keys never reach this window. */
const insidePanel = (target: EventTarget | null) => target instanceof Element && !!target.closest('.browser-panel');

export function BrowserPanel({
  tabId,
  visible,
  contextTargetSessionId = null,
  onTitleChange,
  onPlaced,
}: {
  tabId: string;
  visible: boolean;
  contextTargetSessionId?: string | null;
  onTitleChange?: (name: string) => void;
  /** The page is in its place, or there is none to wait for. */
  onPlaced?: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const openingExternal = useOperationPending(browserExternalEntityKey(tabId), 'browser.openExternal');
  const viewportRef = useRef<HTMLDivElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<GianBrowserState>(EMPTY_STATE);
  const [address, setAddress] = useState('');
  const [editing, setEditing] = useState(false);
  const [inputError, setInputError] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [findResult, setFindResult] = useState<GianBrowserFindResult>(EMPTY_FIND_RESULT);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [downloads, setDownloads] = useState<GianBrowserDownload[]>([]);
  const downloadsRevisionRef = useRef(-1);
  const [permissionRequests, setPermissionRequests] = useState<GianBrowserPermissionRequest[]>([]);
  const permissionsRevisionRef = useRef(-1);
  const [extensionsOpen, setExtensionsOpen] = useState(false);
  const [extensions, setExtensions] = useState<GianBrowserExtension[]>([]);
  const extensionsRevisionRef = useRef(-1);
  const [attachPending, setAttachPending] = useState<'screenshot' | 'snapshot' | null>(null);
  const [frozenFrame, setFrozenFrame] = useState<{ src: string; onScreen: () => void } | null>(null);
  const [copyPending, setCopyPending] = useState(false);
  // The first pointer click that focuses the address keeps the select-all
  // from onFocus (the browser's mouseup would otherwise place a caret).
  const keepSelectionRef = useRef(false);
  const browser = desktopBridge()?.browser;
  const lifecycle = useBrowserTabLifecycle(tabId);
  const contextTargetRef = useRef(contextTargetSessionId);
  contextTargetRef.current = contextTargetSessionId;
  const previousContextTargetRef = useRef(contextTargetSessionId);
  const onPlacedRef = useRef(onPlaced);
  onPlacedRef.current = onPlaced;
  // Latest zoom factor this panel acts on. Local zoom actions update it
  // synchronously so back-to-back shortcut presses never compute from React
  // state that the setZoom IPC round-trip has not flushed yet.
  const zoomFactorRef = useRef(DEFAULT_BROWSER_ZOOM_FACTOR);
  // The initial EMPTY_STATE is a placeholder, not a live reading: only forward
  // titles once real native state has arrived (getState/subscribe/action).
  const stateReceivedRef = useRef(false);
  const lastReportedNameRef = useRef<string | null>(null);
  const applyState = useCallback((next: GianBrowserState) => {
    stateReceivedRef.current = true;
    zoomFactorRef.current = next.zoomFactor;
    setState(next);
  }, []);
  const openFind = useCallback(() => {
    setDownloadsOpen(false);
    setExtensionsOpen(false);
    setFindOpen(true);
  }, []);

  useEffect(() => {
    if (!browser) return;
    let active = true;
    void browser.getState(tabId).then(next => {
      if (active) applyState(next);
    });
    const unsubscribe = browser.subscribe((changedTabId, next) => {
      if (active && changedTabId === tabId) applyState(next);
    });
    // Somebody was looking for words in this page when the Browser came here.
    void browser.getFind?.(tabId).then(find => {
      if (!active || !find) return;
      setFindText(find.text);
      if (find.result) setFindResult(find.result);
      setFindOpen(true);
    }, () => {});
    const unsubscribeFind = browser.subscribeFind((changedTabId, result) => {
      if (active && changedTabId === tabId) setFindResult(result);
    });
    const unsubscribeFindRequested = browser.subscribeFindRequested(changedTabId => {
      if (active && changedTabId === tabId) openFind();
    });
    const unsubscribeAddressRequested = browser.subscribeAddressRequested(changedTabId => {
      if (active && changedTabId === tabId) {
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      }
    });
    const applyDownloads = (snapshot: GianBrowserDownloadsSnapshot) => {
      if (!active || snapshot.revision <= downloadsRevisionRef.current) return;
      downloadsRevisionRef.current = snapshot.revision;
      setDownloads(snapshot.downloads);
    };
    const unsubscribeDownloads = browser.subscribeDownloads(applyDownloads);
    void browser.listDownloads().then(applyDownloads, () => {});
    const applyPermissions = (snapshot: GianBrowserPermissionsSnapshot) => {
      if (!active || snapshot.revision <= permissionsRevisionRef.current) return;
      permissionsRevisionRef.current = snapshot.revision;
      setPermissionRequests(snapshot.requests);
    };
    const unsubscribePermissions = browser.subscribePermissions(applyPermissions);
    void browser.listPermissionRequests().then(applyPermissions, () => {});
    const applyExtensions = (snapshot: GianBrowserExtensionsSnapshot) => {
      if (!active || snapshot.revision <= extensionsRevisionRef.current) return;
      extensionsRevisionRef.current = snapshot.revision;
      setExtensions(snapshot.extensions);
    };
    const unsubscribeExtensions = browser.subscribeExtensions(applyExtensions);
    void browser.listExtensions().then(applyExtensions, () => {});
    return () => {
      active = false;
      unsubscribe();
      unsubscribeFind();
      unsubscribeFindRequested();
      unsubscribeAddressRequested();
      unsubscribeDownloads();
      unsubscribePermissions();
      unsubscribeExtensions();
    };
  }, [browser, tabId, t, applyState, openFind]);

  useEffect(() => {
    if (findOpen) findInputRef.current?.focus();
  }, [findOpen]);

  useEffect(() => {
    if (!visible) {
      closeMenu();
      setFrozenFrame(null);
    }
  }, [visible]);

  // Sheet tab name follows the page title; a blank tab falls back to the
  // default name. Guarded by the last reported name so state echoes never
  // re-trigger the parent rename.
  useEffect(() => {
    if (!onTitleChange || !stateReceivedRef.current) return;
    const name = state.title.trim() || DEFAULT_BROWSER_TAB_NAME;
    if (lastReportedNameRef.current === name) return;
    lastReportedNameRef.current = name;
    onTitleChange(name);
  }, [state.title, onTitleChange]);

  // Push the themed surface color to the native view, re-sending on theme
  // switches (body[data-theme] flips outside this component).
  useEffect(() => {
    if (!browser) return;
    const send = () => {
      const color = readSurfaceColor();
      if (color) void browser.setBackground(tabId, color);
    };
    send();
    const observer = new MutationObserver(send);
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [browser, tabId]);

  const applyZoom = useCallback((factor: number) => {
    if (!browser) return;
    zoomFactorRef.current = factor;
    void browser.setZoom(tabId, factor).then(applyState);
  }, [browser, tabId, applyState]);

  // Renderer-side zoom keys for when the native view is NOT focused (when it
  // is, the main process intercepts them via before-input-event).
  useEffect(() => {
    if (!browser || !visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'l') {
        event.preventDefault();
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
        return;
      }
      if (key === 'r') {
        event.preventDefault();
        void browser.reload(tabId).then(applyState);
        return;
      }
      if (key === 't') {
        // Elsewhere it opens a tab of the window.
        if (!insidePanel(event.target)) return;
        event.preventDefault();
        void browser.createTab({ sourceSessionId: contextTargetSessionId, activate: true });
        return;
      }
      // Back and Forward belong to the page only while the panel has focus;
      // anywhere else they walk the app's own history.
      if (key === '[' || key === ']') {
        if (!insidePanel(event.target)) return;
        event.preventDefault();
        void (key === '[' ? browser.goBack(tabId) : browser.goForward(tabId)).then(applyState);
        return;
      }
      if (key === 'f') {
        event.preventDefault();
        openFind();
        return;
      }
      if (event.key === '=' || event.key === '+') {
        event.preventDefault();
        applyZoom(stepBrowserZoomFactor(zoomFactorRef.current, 1));
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        applyZoom(stepBrowserZoomFactor(zoomFactorRef.current, -1));
      } else if (event.key === '0') {
        event.preventDefault();
        applyZoom(DEFAULT_BROWSER_ZOOM_FACTOR);
      }
    };
    // The mouse's back / forward buttons over the toolbar. App.tsx leaves an
    // event alone that somebody already used.
    const onMouseUp = (event: MouseEvent) => {
      if ((event.button !== 3 && event.button !== 4) || !insidePanel(event.target)) return;
      event.preventDefault();
      void (event.button === 3 ? browser.goBack(tabId) : browser.goForward(tabId)).then(applyState);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mouseup', onMouseUp);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mouseup', onMouseUp);
    };
  }, [browser, visible, applyZoom, openFind, tabId, contextTargetSessionId, applyState]);

  useEffect(() => {
    const changed = previousContextTargetRef.current !== contextTargetSessionId;
    previousContextTargetRef.current = contextTargetSessionId;
    if (!browser || !changed || !state.inspecting) return;
    forgetElement();
    void browser.setInspectMode(tabId, false).then(applyState);
  }, [browser, contextTargetSessionId, state.inspecting, tabId, applyState]);

  function toggleInspect(): void {
    const enabled = !state.inspecting;
    if (enabled && browser && contextTargetSessionId) {
      askForElement(browser, tabId, contextTargetSessionId, () => toast({ kind: 'warning', message: t('composer.context.limitReached') }));
    } else forgetElement();
    void browser?.setInspectMode(tabId, enabled).then(applyState);
  }

  useEffect(() => {
    if (!editing) setAddress(state.url);
  }, [editing, state.url]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!browser || !viewport) return;

    let last: { bounds: GianBrowserBounds; density: number; visible: boolean } | undefined;
    let generation = 0;
    let occluded = false;
    /** Under what lies over it the page is still there until its picture is. */
    let gone = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    let ended = false;
    setFrozenFrame(null);
    /** The page lies in whole units of the window: at an interface zoom other
     *  than 100% up to a device pixel inside its place. The divider reaches as
     *  far as the page does, and the picture that stands in for it has the same
     *  size (browser.css). */
    const panel = viewport.closest<HTMLElement>('.rpanel') ?? viewport;
    const place = (bounds: GianBrowserBounds, shown: boolean) => browser.setLayout(tabId, bounds, shown).then(page => {
      if (!page || !visible) return;
      panel.style.setProperty('--page-left', `${page.x - bounds.x}px`);
      panel.style.setProperty('--page-top', `${page.y - bounds.y}px`);
      panel.style.setProperty('--page-right', `${bounds.x + bounds.width - page.x - page.width}px`);
      panel.style.setProperty('--page-bottom', `${bounds.y + bounds.height - page.y - page.height}px`);
    });
    const sync = () => {
      const rect = viewport.getBoundingClientRect();
      // As it was measured: the desktop app knows the interface zoom and rounds
      // (desktop/src/app-pixels.ts).
      const bounds = { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: Math.max(0, rect.width), height: Math.max(0, rect.height) };
      // A new zoom, or a display of another density, is a new place in the
      // window even when the app's own numbers stay.
      const density = window.devicePixelRatio;
      const covered = overlays?.intersects(rect) ?? false;
      let uncovered = false;
      let placed: Promise<void> | undefined;
      if (covered !== occluded) {
        occluded = covered;
        const request = ++generation;
        clearTimeout(limit);
        if (covered) {
          // The page stays until its picture is there, or its place would be
          // empty for a moment. A slow page must never keep the native surface
          // above a menu, though, or hide it again later.
          const go = () => {
            if (request !== generation || gone) return;
            gone = true;
            sync();
          };
          limit = setTimeout(go, HANDOVER_LIMIT);
          void browser.captureFrame(tabId).catch(() => null).then(image => {
            if (request !== generation) return;
            setFrozenFrame(image ? { src: image, onScreen: go } : null);
            if (!image) go();
          });
          // Nothing has to stand in under a failed load: that fills the stage.
          gone = !!viewport.parentElement?.querySelector(':scope > [data-browser-overlay]');
        } else {
          gone = false;
          uncovered = true;
        }
      }
      const nativeVisible = visible && !gone;
      if (
        !last || last.visible !== nativeVisible
        || last.bounds.x !== bounds.x || last.bounds.y !== bounds.y
        || last.bounds.width !== bounds.width || last.bounds.height !== bounds.height
        || last.density !== density
      ) {
        const first = !last;
        last = { bounds, density, visible: nativeVisible };
        placed = place(bounds, nativeVisible);
        if (first && visible) {
          const there = () => twoFramesLater(() => { if (!ended) onPlacedRef.current?.(); });
          void placed.then(there, there);
        }
      }
      if (uncovered) {
        // The picture stays until the page is over it again.
        const request = generation;
        const drop = () => twoFramesLater(() => { if (request === generation) setFrozenFrame(null); });
        void Promise.resolve(placed).then(drop, drop);
      }
    };
    const overlays = visible ? observeBrowserOverlays(viewport, sync) : null;
    const tick = () => {
      sync();
      if (visible) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      ended = true;
      generation++;
      clearTimeout(limit);
      overlays?.disconnect();
      cancelAnimationFrame(frame);
      if (last?.visible) void browser.setLayout(tabId, last.bounds, false);
    };
  }, [browser, tabId, visible]);

  function submitAddress(event: FormEvent): void {
    event.preventDefault();
    if (!browser) return;
    const normalized = normalizeBrowserAddress(address);
    if (!normalized) {
      setInputError(true);
      return;
    }
    setInputError(false);
    setEditing(false);
    // Leave the field like a browser does, so later page-state updates never
    // race with new typing in a field that is no longer marked as editing.
    addressInputRef.current?.blur();
    void browser.navigate(tabId, normalized).then(applyState);
  }

  function searchPage(text: string, forward: boolean, findNext: boolean): void {
    if (!text.trim()) {
      setFindResult(EMPTY_FIND_RESULT);
      void browser?.stopFindInPage(tabId);
      return;
    }
    void browser?.findInPage(tabId, text, { forward, findNext });
  }

  function submitFind(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    searchPage(findText, true, true);
  }

  function closeFind(): void {
    setFindOpen(false);
    setFindResult(EMPTY_FIND_RESULT);
    void browser?.stopFindInPage(tabId);
  }

  function toggleDownloads(): void {
    setFindOpen(false);
    setExtensionsOpen(false);
    setDownloadsOpen(open => !open);
    if (findOpen) void browser?.stopFindInPage(tabId);
  }

  function toggleExtensions(): void {
    setFindOpen(false);
    setDownloadsOpen(false);
    setExtensionsOpen(open => !open);
    if (findOpen) void browser?.stopFindInPage(tabId);
  }

  // The ⋯ menu may lie over the native view, which is detached then, so a
  // capture would come back empty: wait two frames for it to be back.
  function afterNativeViewRestored(run: () => void): void {
    twoFramesLater(run);
  }

  function notifyAttachResult(result: 'attached' | 'full' | 'capture-failed' | 'upload-failed'): void {
    if (result === 'attached') return;
    toast({
      kind: 'warning',
      message: t(result === 'full' ? 'composer.context.limitReached' : 'browser.attachFailed'),
    });
  }

  function attachScreenshot(): void {
    const sessionId = contextTargetRef.current;
    if (!browser || !sessionId || attachPending) return;
    setAttachPending('screenshot');
    afterNativeViewRestored(() => {
      void attachBrowserPageScreenshot(browser, tabId, sessionId, {
        upload: (sessionId, blob, filename) => dispatchAttachmentUpload(dispatch, { sessionId, blob, filename }),
      })
        .then(notifyAttachResult)
        .finally(() => setAttachPending(null));
    });
  }

  function attachSnapshot(): void {
    const sessionId = contextTargetRef.current;
    if (!browser || !sessionId || attachPending) return;
    setAttachPending('snapshot');
    afterNativeViewRestored(() => {
      void attachBrowserPageSnapshot(browser, tabId, sessionId)
        .then(notifyAttachResult)
        .finally(() => setAttachPending(null));
    });
  }

  function attachTabReference(): void {
    const sessionId = contextTargetRef.current;
    if (!sessionId) return;
    notifyAttachResult(attachBrowserTabReference(sessionId, {
      tabId,
      title: state.title,
      url: state.url,
    }));
  }

  function notifyCopyResult(result: BrowserCopyResult, copiedKey: string): void {
    if (result === 'copied') toast({ kind: 'success', message: t(copiedKey) });
    else if (result === 'failed') toast({ kind: 'warning', message: t('browser.copyFailed') });
  }

  function copyPageUrl(): void {
    void copyBrowserPageUrl(state.url, systemClipboard())
      .then(result => notifyCopyResult(result, 'browser.linkCopied'));
  }

  function copyPageScreenshot(): void {
    if (!browser || copyPending) return;
    setCopyPending(true);
    afterNativeViewRestored(() => {
      void copyBrowserPageScreenshot(browser, tabId, systemClipboard())
        .then(result => notifyCopyResult(result, 'browser.screenshotCopied'))
        .finally(() => setCopyPending(false));
    });
  }

  function openExternally(): void {
    dispatch('browser.openExternal', { tabId });
  }

  const noPage = !state.url;
  const noChat = noPage || !contextTargetSessionId;
  const attach = (id: string, label: string, icon: LucideIcon, disabled: boolean, onSelect: () => void): MenuEntry =>
    ({ id, label: t(label), icon, disabled, ...(noChat && { tip: t('browser.attachUnavailable') }), onSelect });
  const more = useMenuButton(() => [
    { id: 'copy-link', label: t('browser.copyLink'), icon: Copy, disabled: noPage, onSelect: copyPageUrl },
    { id: 'open-default', label: t('browser.openDefault'), icon: ExternalLink, disabled: !state.canOpenExternal || openingExternal, onSelect: openExternally },
    { id: 'find', label: t('browser.find'), icon: Search, disabled: noPage, onSelect: openFind },
    { id: 'copy-screenshot', label: t('browser.copyScreenshot'), icon: ImageDown, disabled: noPage || copyPending, onSelect: copyPageScreenshot },
    { kind: 'separator', id: 'sep-zoom' },
    { id: 'zoom-in', label: t('browser.zoomIn'), icon: Plus, keepOpen: true, disabled: state.zoomFactor >= MAX_BROWSER_ZOOM_FACTOR,
      onSelect: () => applyZoom(stepBrowserZoomFactor(zoomFactorRef.current, 1)) },
    { id: 'zoom-out', label: t('browser.zoomOut'), icon: Minus, keepOpen: true, disabled: state.zoomFactor <= MIN_BROWSER_ZOOM_FACTOR,
      onSelect: () => applyZoom(stepBrowserZoomFactor(zoomFactorRef.current, -1)) },
    { id: 'zoom-reset', label: t('browser.zoomReset'), icon: Scan, hint: `${Math.round(state.zoomFactor * 100)}%`, keepOpen: true,
      disabled: state.zoomFactor === DEFAULT_BROWSER_ZOOM_FACTOR, onSelect: () => applyZoom(DEFAULT_BROWSER_ZOOM_FACTOR) },
    { kind: 'separator', id: 'sep-attach' },
    { kind: 'header', id: 'attach', label: t('browser.attachToChat') },
    attach('attach-screenshot', 'browser.attachScreenshot', Camera, noChat || attachPending !== null, attachScreenshot),
    attach('attach-snapshot', 'browser.attachSnapshot', TextAlignStart, noChat || attachPending !== null, attachSnapshot),
    attach('attach-tab', 'browser.attachTab', Link, noChat, attachTabReference),
    { kind: 'separator', id: 'sep-tools' },
    { id: 'downloads', label: t('browser.downloads'), icon: Download, onSelect: toggleDownloads, ...(activeDownloadCount > 0 && { hint: String(activeDownloadCount) }) },
    { id: 'extensions', label: t('browser.extensions'), icon: Puzzle, onSelect: toggleExtensions },
    { kind: 'separator', id: 'sep-dev' },
    { id: 'devtools', label: t('browser.devTools'), icon: CodeXml, disabled: noPage, onSelect: () => { void browser?.openDevTools(tabId); } },
  ], { label: t('browser.more'), align: 'end' });
  const closeMenu = more.close;

  function retryPage(): void {
    void (state.recoverable ? browser?.recover(tabId) : browser?.reload(tabId))?.then(applyState);
  }

  function handleAddressKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    // Esc first reverts an edit; a second Esc (nothing to revert) leaves the field.
    if (address !== state.url || inputError) {
      setAddress(state.url);
      setInputError(false);
      requestAnimationFrame(() => addressInputRef.current?.select());
      return;
    }
    addressInputRef.current?.blur();
  }

  function handleFindKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeFind();
    } else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      searchPage(findText, false, true);
    }
  }

  if (!browser) {
    return <EmptyState kind="unavailable" icon={<Globe />} title={t('browser.desktopOnly')} />;
  }

  const activeDownloadCount = downloads.filter(download => download.canCancel).length;
  const permissionRequest = permissionRequests.find(request => request.tabId === tabId) ?? null;
  // A main-frame load failure or a crashed page gets the full failed-load
  // state; other engine messages (an unsupported URL, a busy page) stay in
  // the quiet status line above the page.
  const failed = !state.loading && (lifecycle === 'error' || lifecycle === 'crashed');
  const security = describeBrowserAddress(state.url).security;
  const showDisplay = !editing && address === state.url && !!state.url;
  const failedHost = describeBrowserAddress(state.url).host;

  return (
    <div className="browser-panel" data-testid="browser-panel">
      <ToolRow className="browser-tools">
        <div className="tool-actions" role="group" aria-label={t('browser.navigation')}>
          <IconButton size="composer" icon={<ArrowLeft />} label={t('browser.back')} disabled={!state.canGoBack} onClick={() => void browser.goBack(tabId).then(applyState)} />
          <IconButton size="composer" icon={<ArrowRight />} label={t('browser.forward')} disabled={!state.canGoForward} onClick={() => void browser.goForward(tabId).then(applyState)} />
          <IconButton size="composer" icon={state.loading ? <X /> : <RotateCw />} label={t(state.loading ? 'browser.stop' : 'browser.reload')} disabled={!state.url}
                      onClick={() => void (state.loading ? browser.stop(tabId) : browser.reload(tabId)).then(applyState)} />
        </div>
        <form className={`browser-address${inputError ? ' invalid' : ''}${showDisplay ? ' is-resting' : ''}`}
              data-security={state.url ? security : 'blank'}
              onSubmit={submitAddress}>
          <AddressSecurity security={state.url ? security : 'blank'} />
          <LiveInput
            ref={addressInputRef}
            aria-label={t('browser.address')}
            aria-invalid={inputError || undefined}
            {...tip(inputError ? t('browser.address.invalid') : undefined)}
            value={address}
            placeholder={t('browser.address.placeholder')}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            onPointerDown={event => {
              keepSelectionRef.current = document.activeElement !== event.currentTarget;
            }}
            onMouseUp={event => {
              if (!keepSelectionRef.current) return;
              keepSelectionRef.current = false;
              event.preventDefault();
            }}
            onFocus={event => { setEditing(true); event.currentTarget.select(); }}
            onBlur={() => { setEditing(false); setAddress(state.url); setInputError(false); }}
            onValueChange={words => { setAddress(words); setInputError(false); }}
            onKeyDown={handleAddressKeyDown}
          />
          {showDisplay && <AddressDisplay url={state.url} />}
        </form>
        <IconButton size="composer" icon={<SquareMousePointer />} label={t('browser.inspectElement')} hint={noChat ? t('browser.inspectElementUnavailable') : undefined}
                    disabled={noChat} aria-pressed={state.inspecting} onClick={toggleInspect} />
        <IconButton size="composer" className="browser-outside" icon={<ExternalLink />} label={t('browser.openExternal')}
          disabled={!state.canOpenExternal || openingExternal}
          onClick={() => dispatch('browser.openExternal', { tabId })} />
        <IconButton size="composer" icon={<EllipsisVertical />} label={t('browser.more')} {...more.button}
                    onClick={event => {
                      if (findOpen) closeFind();
                      setDownloadsOpen(false);
                      setExtensionsOpen(false);
                      more.button.onClick(event);
                    }} />
        {more.menu}
        <div className={`browser-progress${state.loading ? ' is-active' : ''}`}
             data-testid="browser-progress"
             role="progressbar"
             aria-label={t('browser.loading')}
             aria-hidden={!state.loading}
             aria-busy={state.loading} />
      </ToolRow>
      {findOpen && (
        <form className="tool-row" aria-label={t('browser.find')} onSubmit={submitFind}>
          <Input
            ref={findInputRef}
            size="sm"
            className="browser-find"
            aria-label={t('browser.find.input')}
            value={findText}
            onValueChange={words => {
              setFindText(words);
              searchPage(words, true, false);
            }}
            onKeyDown={handleFindKeyDown}
          />
          <output className="tool-state" aria-live="polite">
            {findResult.matches > 0 ? `${findResult.activeMatchOrdinal}/${findResult.matches}` : '0/0'}
          </output>
          <IconButton size="composer" icon={<ChevronUp />} label={t('browser.find.previous')} disabled={!findText.trim()} onClick={() => searchPage(findText, false, true)} />
          <IconButton size="composer" icon={<ChevronDown />} label={t('browser.find.next')} disabled={!findText.trim()} onClick={() => searchPage(findText, true, true)} />
          <IconButton size="composer" icon={<X />} label={t('browser.find.close')} onClick={closeFind} />
        </form>
      )}
      {downloadsOpen && (
        <BrowserList title={t('browser.downloads')} onClose={() => setDownloadsOpen(false)}>
          {downloads.length === 0 && <EmptyLine>{t('browser.downloads.empty')}</EmptyLine>}
          {downloads.map(download => (
            <div className="browser-row" key={download.id}>
              <div className="browser-row-text">
                <strong {...tipIfCut()}>{download.filename}</strong>
                <span>
                  {t(`browser.download.${download.status}`)} · {formatDownloadBytes(download.receivedBytes)}
                  {download.totalBytes > 0 ? ` / ${formatDownloadBytes(download.totalBytes)}` : ''}
                </span>
              </div>
              {download.canReveal && (
                <IconButton size="composer" icon={<FolderOpen />} label={t('browser.download.reveal')} onClick={() => void browser.revealDownload(download.id)} />
              )}
              {download.canCancel && (
                <IconButton size="composer" icon={<X />} label={t('browser.download.cancel')} onClick={() => void browser.cancelDownload(download.id)} />
              )}
            </div>
          ))}
        </BrowserList>
      )}
      {extensionsOpen && (
        <BrowserList title={t('browser.extensions')} onClose={() => setExtensionsOpen(false)}
                     action={<Button size="sm" onClick={() => void browser.installExtension()}>{t('browser.extension.install')}</Button>}>
          {extensions.length === 0 && <EmptyLine>{t('browser.extensions.empty')}</EmptyLine>}
          {extensions.map(extension => (
            <div className="browser-row" key={extension.key}>
              <Switch checked={extension.enabled} label={`${extension.name} ${t('browser.extension.enabled')}`}
                      onCheckedChange={on => void browser.setExtensionEnabled(extension.key, on)} />
              <div className="browser-row-text">
                <strong {...tipIfCut()}>{extension.name}</strong>
                <span>{extension.version
                  ? `${extension.version} · ${t(`browser.extension.${extension.status}`)}`
                  : t(`browser.extension.${extension.status}`)}</span>
                {extension.error && <em {...tipIfCut()}>{extension.error}</em>}
                {!extension.error && extension.warnings[0] && (
                  <em {...tip(extension.warnings.join('\n'))}>{extension.warnings[0]}</em>
                )}
              </div>
              <IconButton size="composer" icon={<Trash2 />} label={t('browser.extension.remove')} onClick={() => void browser.removeExtension(extension.key)} />
            </div>
          ))}
        </BrowserList>
      )}
      {permissionRequest && (
        <Alert small className="browser-notice" role="alertdialog" aria-label={t('browser.permission.request')}
               title={permissionRequest.origin}
               action={(
                 <>
                   <Button size="sm" onClick={() => void browser.respondPermission(permissionRequest.id, 'deny')}>{t('browser.permission.deny')}</Button>
                   <Button size="sm" onClick={() => void browser.respondPermission(permissionRequest.id, 'allow_once')}>{t('browser.permission.allowOnce')}</Button>
                   <Button size="sm" variant="primary" onClick={() => void browser.respondPermission(permissionRequest.id, 'allow_always')}>{t('browser.permission.allowAlways')}</Button>
                 </>
               )}>
          {t('browser.permission.wants').replace('{what}', permissionRequest.kinds.map(kind => t(`browser.permission.${kind}`)).join(', '))}
        </Alert>
      )}
      {state.error && !failed && (
        <Alert small tone="warning" className="browser-notice"
               action={state.recoverable && <Button size="sm" onClick={() => void browser.recover(tabId).then(applyState)}>{t('browser.recover')}</Button>}>
          {state.error}
        </Alert>
      )}
      <div className="browser-stage">
        <div className="browser-viewport" ref={viewportRef} aria-label={t('browser.viewport')} />
        {frozenFrame && (
          <img className="browser-freeze" src={frozenFrame.src} alt="" aria-hidden="true" draggable={false}
               onLoad={event => {
                 const drawn = () => twoFramesLater(frozenFrame.onScreen);
                 void event.currentTarget.decode().then(drawn, drawn);
               }} />
        )}
        {failed && (
          // A stage overlay: the detector hides the native view (which would
          // otherwise paint the engine's blank error page above it).
          <EmptyState className="browser-failed" kind="unavailable" role="alert" data-browser-overlay="failed" data-testid="browser-failed"
                      icon={<CloudOff />}
                      title={t(lifecycle === 'crashed' ? 'browser.failed.crashedTitle' : 'browser.failed.title')}
                      description={(
                        <>
                          {failedHost ? t('browser.failed.bodyHost').replace('{host}', failedHost) : t('browser.failed.body')}
                          {state.error && <code {...tipIfCut()}>{state.error}</code>}
                        </>
                      )}
                      action={(
                        <>
                          <Button icon={<RotateCw />} onClick={retryPage} disabled={!state.url}>{t('browser.failed.retry')}</Button>
                          <Button onClick={() => { addressInputRef.current?.focus(); addressInputRef.current?.select(); }}>{t('browser.failed.edit')}</Button>
                        </>
                      )} />
        )}
      </div>
    </div>
  );
}
