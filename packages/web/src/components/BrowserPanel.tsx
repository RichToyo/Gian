import { observeBrowserOverlays } from '../controllers/browser-overlays.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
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
  Search,
  SquareMousePointer,
  TextAlignStart,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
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
import { injectComposerContextItems } from './Composer.js';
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
    <span className="browser-address-security" data-security={security} role="img"
          aria-label={label} title={label}>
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

/** Focus or pointer in the panel's own controls. The page itself is a native
 *  view: its keys never reach this window. */
const insidePanel = (target: EventTarget | null) => target instanceof Element && !!target.closest('.browser-panel');

export function BrowserPanel({
  tabId,
  visible,
  contextTargetSessionId = null,
  onTitleChange,
}: {
  tabId: string;
  visible: boolean;
  contextTargetSessionId?: string | null;
  onTitleChange?: (name: string) => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const openingExternal = useOperationPending(browserExternalEntityKey(tabId), 'browser.openExternal');
  const viewportRef = useRef<HTMLDivElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [attachPending, setAttachPending] = useState<'screenshot' | 'snapshot' | null>(null);
  const [frozenFrame, setFrozenFrame] = useState<string | null>(null);
  const [copyPending, setCopyPending] = useState(false);
  // The first pointer click that focuses the address keeps the select-all
  // from onFocus (the browser's mouseup would otherwise place a caret).
  const keepSelectionRef = useRef(false);
  const browser = desktopBridge()?.browser;
  const lifecycle = useBrowserTabLifecycle(tabId);
  const contextTargetRef = useRef(contextTargetSessionId);
  contextTargetRef.current = contextTargetSessionId;
  const previousContextTargetRef = useRef(contextTargetSessionId);
  const inspectTargetRef = useRef<string | null>(null);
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
    setMenuOpen(false);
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
    const unsubscribeElement = browser.subscribeElement((changedTabId, capture) => {
      const sessionId = inspectTargetRef.current;
      inspectTargetRef.current = null;
      if (
        !active
        || changedTabId !== tabId
        || !sessionId
        || contextTargetRef.current !== sessionId
      ) return;
      const added = injectComposerContextItems(sessionId, [{
        type: 'browserElement',
        id: crypto.randomUUID(),
        ...capture,
      }]);
      if (!added) toast({ kind: 'warning', message: t('composer.context.limitReached') });
    });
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
      unsubscribeElement();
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
    if (!menuOpen) return;
    const focusFrame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    });
    const closeOnPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !menuButtonRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMenuOpen(false);
      menuButtonRef.current?.focus();
    };
    document.addEventListener('pointerdown', closeOnPointerDown);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('pointerdown', closeOnPointerDown);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!visible) {
      setMenuOpen(false);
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
    inspectTargetRef.current = null;
    void browser.setInspectMode(tabId, false).then(applyState);
  }, [browser, contextTargetSessionId, state.inspecting, tabId, applyState]);

  function toggleInspect(): void {
    const enabled = !state.inspecting;
    inspectTargetRef.current = enabled ? contextTargetSessionId : null;
    void browser?.setInspectMode(tabId, enabled).then(applyState);
  }

  useEffect(() => {
    if (!editing) setAddress(state.url);
  }, [editing, state.url]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!browser || !viewport) return;

    let last: { bounds: GianBrowserBounds; visible: boolean } | undefined;
    let generation = 0;
    let occluded = false;
    let frame = 0;
    setFrozenFrame(null);
    const sync = () => {
      const rect = viewport.getBoundingClientRect();
      const bounds = {
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.max(0, Math.round(rect.width)),
        height: Math.max(0, Math.round(rect.height)),
      };
      const covered = overlays?.intersects(rect) ?? false;
      if (covered !== occluded) {
        occluded = covered;
        const request = ++generation;
        if (covered) {
          // Issue ordered IPCs without awaiting capture: a slow page must
          // never keep the native surface above a menu or re-hide it later.
          void browser.captureFrame(tabId).then(image => {
            if (request === generation) setFrozenFrame(image);
          }).catch(() => undefined);
        } else {
          setFrozenFrame(null);
        }
      }
      const nativeVisible = visible && !covered;
      if (
        !last || last.visible !== nativeVisible
        || last.bounds.x !== bounds.x || last.bounds.y !== bounds.y
        || last.bounds.width !== bounds.width || last.bounds.height !== bounds.height
      ) {
        last = { bounds, visible: nativeVisible };
        void browser.setLayout(tabId, bounds, nativeVisible);
      }
    };
    const overlays = visible ? observeBrowserOverlays(viewport, sync) : null;
    const tick = () => {
      sync();
      if (visible) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      generation++;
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
    setMenuOpen(false);
    setFindOpen(false);
    setExtensionsOpen(false);
    setDownloadsOpen(open => !open);
    if (findOpen) void browser?.stopFindInPage(tabId);
  }

  function toggleExtensions(): void {
    setMenuOpen(false);
    setFindOpen(false);
    setDownloadsOpen(false);
    setExtensionsOpen(open => !open);
    if (findOpen) void browser?.stopFindInPage(tabId);
  }

  function toggleMenu(): void {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    if (findOpen) closeFind();
    setDownloadsOpen(false);
    setExtensionsOpen(false);
    setMenuOpen(true);
  }

  // While the ⋯ menu is open the native view is detached, so a capture taken
  // then would come back empty. Close the menu and wait two frames for the
  // layout effect to reattach and repaint the view before capturing.
  function afterNativeViewRestored(run: () => void): void {
    setMenuOpen(false);
    requestAnimationFrame(() => requestAnimationFrame(run));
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
    setMenuOpen(false);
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
    setMenuOpen(false);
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
    setMenuOpen(false);
    dispatch('browser.openExternal', { tabId });
  }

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
    return <div className="browser-unavailable">{t('browser.desktopOnly')}</div>;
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
      <div className="browser-toolbar">
        <div className="browser-nav" role="group" aria-label={t('browser.navigation')}>
          <button type="button" className="browser-tool" disabled={!state.canGoBack}
                  aria-label={t('browser.back')} title={t('browser.back')}
                  onClick={() => void browser.goBack(tabId).then(applyState)}>
            <ArrowLeft aria-hidden />
          </button>
          <button type="button" className="browser-tool" disabled={!state.canGoForward}
                  aria-label={t('browser.forward')} title={t('browser.forward')}
                  onClick={() => void browser.goForward(tabId).then(applyState)}>
            <ArrowRight aria-hidden />
          </button>
          <button type="button" className={`browser-tool${state.loading ? ' is-stop' : ''}`}
                  aria-label={state.loading ? t('browser.stop') : t('browser.reload')}
                  title={state.loading ? t('browser.stop') : t('browser.reload')}
                  disabled={!state.url}
                  onClick={() => void (state.loading ? browser.stop(tabId) : browser.reload(tabId)).then(applyState)}>
            {state.loading ? <X aria-hidden /> : <RotateCw aria-hidden />}
          </button>
        </div>
        <form className={`browser-address${inputError ? ' invalid' : ''}${showDisplay ? ' is-resting' : ''}`}
              data-security={state.url ? security : 'blank'}
              onSubmit={submitAddress}>
          <AddressSecurity security={state.url ? security : 'blank'} />
          <input
            ref={addressInputRef}
            aria-label={t('browser.address')}
            aria-invalid={inputError || undefined}
            title={inputError ? t('browser.address.invalid') : undefined}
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
            onChange={event => { setAddress(event.target.value); setInputError(false); }}
            onKeyDown={handleAddressKeyDown}
          />
          {showDisplay && <AddressDisplay url={state.url} />}
        </form>
        <button
          type="button"
          className={`browser-tool${state.inspecting ? ' is-active' : ''}`}
          disabled={!state.url || !contextTargetSessionId}
          aria-label={t('browser.inspectElement')}
          title={state.url && contextTargetSessionId
            ? t('browser.inspectElement')
            : t('browser.inspectElementUnavailable')}
          aria-pressed={state.inspecting}
          onClick={toggleInspect}
        >
          <SquareMousePointer aria-hidden />
        </button>
        <button type="button" className="browser-tool" disabled={!state.canOpenExternal || openingExternal}
                aria-label={t('browser.openExternal')}
                title={t('browser.openExternal')}
                onClick={() => dispatch('browser.openExternal', { tabId })}>
          <ExternalLink aria-hidden />
        </button>
        <button ref={menuButtonRef} type="button"
                className={`browser-tool${menuOpen ? ' is-active' : ''}`}
                aria-label={t('browser.more')}
                title={t('browser.more')}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={toggleMenu}>
          <EllipsisVertical aria-hidden />
        </button>
        <div className={`browser-progress${state.loading ? ' is-active' : ''}`}
             data-testid="browser-progress"
             role="progressbar"
             aria-label={t('browser.loading')}
             aria-hidden={!state.loading}
             aria-busy={state.loading} />
      </div>
      {findOpen && (
        <form className="browser-find" aria-label={t('browser.find')} onSubmit={submitFind}>
          <Search aria-hidden />
          <input
            ref={findInputRef}
            aria-label={t('browser.find.input')}
            value={findText}
            onChange={event => {
              setFindText(event.target.value);
              searchPage(event.target.value, true, false);
            }}
            onKeyDown={handleFindKeyDown}
          />
          <output aria-live="polite">
            {findResult.matches > 0 ? `${findResult.activeMatchOrdinal}/${findResult.matches}` : '0/0'}
          </output>
          <button type="button" className="browser-tool" disabled={!findText.trim()}
                  aria-label={t('browser.find.previous')}
                  onClick={() => searchPage(findText, false, true)}>
            <ChevronUp aria-hidden />
          </button>
          <button type="button" className="browser-tool" disabled={!findText.trim()}
                  aria-label={t('browser.find.next')}
                  onClick={() => searchPage(findText, true, true)}>
            <ChevronDown aria-hidden />
          </button>
          <button type="button" className="browser-tool" aria-label={t('browser.find.close')}
                  onClick={closeFind}>
            <X aria-hidden />
          </button>
        </form>
      )}
      {downloadsOpen && (
        <div className="browser-downloads" aria-label={t('browser.downloads')}>
          {downloads.length === 0 && (
            <div className="browser-download-empty">{t('browser.downloads.empty')}</div>
          )}
          {downloads.map(download => (
            <div className="browser-download-row" key={download.id}>
              <div className="browser-download-copy">
                <strong title={download.filename}>{download.filename}</strong>
                <span>{t(`browser.download.${download.status}`)}</span>
              </div>
              <span className="browser-download-size">
                {formatDownloadBytes(download.receivedBytes)}
                {download.totalBytes > 0 ? ` / ${formatDownloadBytes(download.totalBytes)}` : ''}
              </span>
              {download.canReveal && (
                <button type="button" className="browser-tool"
                        aria-label={t('browser.download.reveal')}
                        onClick={() => void browser.revealDownload(download.id)}>
                  <FolderOpen aria-hidden />
                </button>
              )}
              {download.canCancel && (
                <button type="button" className="browser-tool"
                        aria-label={t('browser.download.cancel')}
                        onClick={() => void browser.cancelDownload(download.id)}>
                  <X aria-hidden />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {extensionsOpen && (
        <div className="browser-extensions" aria-label={t('browser.extensions')}>
          <div className="browser-extension-header">
            <span>{t('browser.extensions')}</span>
            <button type="button" className="btn secondary"
                    onClick={() => void browser.installExtension()}>
              {t('browser.extension.install')}
            </button>
          </div>
          {extensions.length === 0 && (
            <div className="browser-extension-empty">{t('browser.extensions.empty')}</div>
          )}
          {extensions.map(extension => (
            <div className="browser-extension-row" key={extension.key}>
              <label className="browser-extension-toggle">
                <input type="checkbox" checked={extension.enabled}
                       aria-label={`${extension.name} ${t('browser.extension.enabled')}`}
                       onChange={event => void browser.setExtensionEnabled(
                         extension.key,
                         event.target.checked,
                       )} />
                <span />
              </label>
              <div className="browser-extension-copy">
                <strong title={extension.name}>{extension.name}</strong>
                <span>{extension.version
                  ? `${extension.version} · ${t(`browser.extension.${extension.status}`)}`
                  : t(`browser.extension.${extension.status}`)}</span>
                {extension.error && <em title={extension.error}>{extension.error}</em>}
                {!extension.error && extension.warnings[0] && (
                  <em title={extension.warnings.join('\n')}>{extension.warnings[0]}</em>
                )}
              </div>
              <button type="button" className="browser-tool"
                      aria-label={t('browser.extension.remove')}
                      onClick={() => void browser.removeExtension(extension.key)}>
                <Trash2 aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}
      {permissionRequest && (
        <div className="browser-permission" role="alertdialog"
             aria-label={t('browser.permission.request')}>
          <div className="browser-permission-copy">
            <strong>{permissionRequest.origin}</strong>
            <span>{permissionRequest.kinds
              .map(kind => t(`browser.permission.${kind}`))
              .join(', ')}</span>
          </div>
          <button type="button" className="btn secondary"
                  onClick={() => void browser.respondPermission(permissionRequest.id, 'deny')}>
            {t('browser.permission.deny')}
          </button>
          <button type="button" className="btn secondary"
                  onClick={() => void browser.respondPermission(permissionRequest.id, 'allow_once')}>
            {t('browser.permission.allowOnce')}
          </button>
          <button type="button" className="btn primary"
                  onClick={() => void browser.respondPermission(permissionRequest.id, 'allow_always')}>
            {t('browser.permission.allowAlways')}
          </button>
        </div>
      )}
      {state.error && !failed && (
        <div className="browser-status" role="status">
          <TriangleAlert aria-hidden />
          <span>{state.error}</span>
          {state.recoverable && (
            <button type="button" className="btn sm secondary"
                    onClick={() => void browser.recover(tabId).then(applyState)}>
              {t('browser.recover')}
            </button>
          )}
        </div>
      )}
      <div className="browser-stage">
        <div className="browser-viewport" ref={viewportRef} aria-label={t('browser.viewport')} />
        {frozenFrame && (
          <img className="browser-freeze" src={frozenFrame} alt="" aria-hidden="true" draggable={false} />
        )}
        {failed && (
          // A stage overlay: the detector hides the native view (which would
          // otherwise paint the engine's blank error page above it).
          <div className="browser-failed" role="alert" data-browser-overlay="failed"
               data-testid="browser-failed">
            <div className="browser-failed-card">
              <span className="browser-failed-icon" aria-hidden><CloudOff /></span>
              <strong>{t(lifecycle === 'crashed' ? 'browser.failed.crashedTitle' : 'browser.failed.title')}</strong>
              <p>
                {failedHost
                  ? t('browser.failed.bodyHost').replace('{host}', failedHost)
                  : t('browser.failed.body')}
              </p>
              {state.error && <code title={state.error}>{state.error}</code>}
              <div className="browser-failed-actions">
                <button type="button" className="btn sm primary" onClick={retryPage}
                        disabled={!state.url}>
                  <RotateCw aria-hidden />
                  {t('browser.failed.retry')}
                </button>
                <button type="button" className="btn sm secondary"
                        onClick={() => {
                          addressInputRef.current?.focus();
                          addressInputRef.current?.select();
                        }}>
                  {t('browser.failed.edit')}
                </button>
              </div>
            </div>
          </div>
        )}
        {menuOpen && (
          <div className="browser-menu" ref={menuRef} role="menu" aria-label={t('browser.more')}>
            <div className="browser-menu-quick" role="group" aria-label={t('browser.quickActions')}>
              <button type="button" className="browser-quick" role="menuitem"
                      disabled={!state.url}
                      aria-label={t('browser.copyLink')} title={t('browser.copyLink')}
                      onClick={copyPageUrl}>
                <Copy aria-hidden />
                <span aria-hidden>{t('browser.quick.copyLink')}</span>
              </button>
              <button type="button" className="browser-quick" role="menuitem"
                      disabled={!state.canOpenExternal || openingExternal}
                      aria-label={t('browser.openDefault')} title={t('browser.openDefault')}
                      onClick={openExternally}>
                <ExternalLink aria-hidden />
                <span aria-hidden>{t('browser.quick.openDefault')}</span>
              </button>
              <button type="button" className="browser-quick" role="menuitem"
                      disabled={!state.url}
                      aria-label={t('browser.find')} title={t('browser.find')}
                      onClick={openFind}>
                <Search aria-hidden />
                <span aria-hidden>{t('browser.quick.find')}</span>
              </button>
              <button type="button" className="browser-quick" role="menuitem"
                      disabled={!state.url || copyPending}
                      aria-label={t('browser.copyScreenshot')} title={t('browser.copyScreenshot')}
                      onClick={copyPageScreenshot}>
                <ImageDown aria-hidden />
                <span aria-hidden>{t('browser.quick.screenshot')}</span>
              </button>
            </div>
            <div className="browser-menu-zoom" role="group" aria-label={t('browser.zoom')}>
              <span>{t('browser.zoom')}</span>
              <div className="browser-menu-zoom-controls">
                <button type="button" className="browser-tool"
                        aria-label={t('browser.zoomOut')}
                        disabled={state.zoomFactor <= MIN_BROWSER_ZOOM_FACTOR}
                        onClick={() => applyZoom(stepBrowserZoomFactor(zoomFactorRef.current, -1))}>
                  <Minus size={ICON_SIZE_SMALL} aria-hidden />
                </button>
                <button type="button" className="browser-tool browser-zoom-level"
                        aria-label={t('browser.zoomReset')}
                        title={t('browser.zoomReset')}
                        disabled={state.zoomFactor === DEFAULT_BROWSER_ZOOM_FACTOR}
                        onClick={() => applyZoom(DEFAULT_BROWSER_ZOOM_FACTOR)}>
                  {Math.round(state.zoomFactor * 100)}%
                </button>
                <button type="button" className="browser-tool"
                        aria-label={t('browser.zoomIn')}
                        disabled={state.zoomFactor >= MAX_BROWSER_ZOOM_FACTOR}
                        onClick={() => applyZoom(stepBrowserZoomFactor(zoomFactorRef.current, 1))}>
                  <Plus size={ICON_SIZE_SMALL} aria-hidden />
                </button>
              </div>
            </div>
            <div className="browser-menu-separator" />
            <div className="browser-menu-label" aria-hidden>{t('browser.attachToChat')}</div>
            <button type="button" className="browser-menu-item" role="menuitem"
                    disabled={!state.url || !contextTargetSessionId || attachPending !== null}
                    title={state.url && contextTargetSessionId
                      ? t('browser.attachScreenshot')
                      : t('browser.attachUnavailable')}
                    onClick={attachScreenshot}>
              <Camera size={ICON_SIZE_SMALL} aria-hidden />
              <span>{t('browser.attachScreenshot')}</span>
            </button>
            <button type="button" className="browser-menu-item" role="menuitem"
                    disabled={!state.url || !contextTargetSessionId || attachPending !== null}
                    title={state.url && contextTargetSessionId
                      ? t('browser.attachSnapshot')
                      : t('browser.attachUnavailable')}
                    onClick={attachSnapshot}>
              <TextAlignStart size={ICON_SIZE_SMALL} aria-hidden />
              <span>{t('browser.attachSnapshot')}</span>
            </button>
            <button type="button" className="browser-menu-item" role="menuitem"
                    disabled={!state.url || !contextTargetSessionId}
                    title={state.url && contextTargetSessionId
                      ? t('browser.attachTab')
                      : t('browser.attachUnavailable')}
                    onClick={attachTabReference}>
              <Link size={ICON_SIZE_SMALL} aria-hidden />
              <span>{t('browser.attachTab')}</span>
            </button>
            <div className="browser-menu-separator" />
            <button type="button" className="browser-menu-item" role="menuitem"
                    onClick={toggleDownloads}>
              <Download size={ICON_SIZE_SMALL} aria-hidden />
              <span>{t('browser.downloads')}</span>
              {activeDownloadCount > 0 && <span className="browser-menu-badge">{activeDownloadCount}</span>}
            </button>
            <button type="button" className="browser-menu-item" role="menuitem"
                    onClick={toggleExtensions}>
              <Puzzle size={ICON_SIZE_SMALL} aria-hidden />
              <span>{t('browser.extensions')}</span>
            </button>
            <div className="browser-menu-separator" />
            <button type="button" className="browser-menu-item" role="menuitem"
                    disabled={!state.url}
                    onClick={() => { setMenuOpen(false); void browser.openDevTools(tabId); }}>
              <CodeXml size={ICON_SIZE_SMALL} aria-hidden />
              <span>{t('browser.devTools')}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
