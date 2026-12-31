import { randomUUID } from 'node:crypto';
import type { Debugger, WebContents } from 'electron';
import type {
  GianBrowserPageReference,
  GianBrowserTabSnapshot,
  GianToolErrorCode,
  GianToolMethod,
  GianToolMethodData,
  GianToolMethodParams,
} from '@gian/shared';
import { CLICK_BLOCKED_BY, inputNotReceived, isHiddenPage, readyBrowserPage, sendBrowserInput, takesKey } from './browser-input.js';
import { scrollBackgroundPage, withBackgroundViewport } from './browser-surface.js';
import type { BrowserController } from './browser-controller.js';
import { clearBrowserCursor, showBrowserCursor, withBrowserCursor } from './browser-cursor.js';
import type { BrowserAgentAction, BrowserControlLease } from './browser-domain.js';
import {
  AgentBrowserDriver,
  AgentBrowserDriverError,
  boundSnapshot,
  diffLines,
} from './agent-browser-driver.js';

const BROWSER_METHODS = new Set<GianToolMethod>([
  'browser.tabs',
  'browser.open',
  'browser.snapshot',
  'browser.scroll',
  'browser.batch',
  'browser.diagnostics',
  'browser.click',
  'browser.fill',
  'browser.press',
  'browser.wait',
  'browser.evaluate',
  'browser.screenshot',
  'browser.go_back',
  'browser.reload',
  'browser.close',
]);
// A snapshot belongs to the layout that is clicked afterwards.
const NEEDS_READY_PAGE = new Set(['browser.snapshot', 'browser.click', 'browser.fill', 'browser.press']);
const INTERACTIVE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);
const MAX_SNAPSHOT_TEXT = 128 * 1024;
const MAX_EVALUATION_BYTES = 256 * 1024;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

interface AxValue {
  value?: unknown;
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  description?: AxValue;
  backendDOMNodeId?: number;
  childIds?: string[];
  properties?: Array<{ name?: string; value?: AxValue }>;
}

interface BrowserSnapshotReference {
  backendNodeId: number;
}

interface BrowserSnapshotRecord {
  id: string;
  page: GianBrowserPageReference;
  refs: Map<string, BrowserSnapshotReference>;
}

export class BrowserAutomationError extends Error {
  constructor(
    readonly code: GianToolErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BrowserAutomationError';
  }
}

export function isBrowserToolMethod(method: GianToolMethod): boolean {
  return BROWSER_METHODS.has(method);
}

function axString(value: AxValue | undefined): string {
  if (typeof value?.value === 'string') return value.value;
  if (typeof value?.value === 'number' || typeof value?.value === 'boolean') {
    return String(value.value);
  }
  return '';
}

function compactText(value: string, limit = 500): string {
  const compact = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return compact.length > limit ? `${compact.slice(0, limit - 1)}...` : compact;
}

function quoted(value: string): string {
  return JSON.stringify(compactText(value));
}

function isFocusable(node: AxNode): boolean {
  return node.properties?.some(property => (
    (property.name === 'focusable' || property.name === 'editable' || property.name === 'clickable')
    && property.value?.value === true
  )) === true;
}

function pageSnapshot(controller: BrowserController, tabId: string): GianBrowserTabSnapshot {
  const tab = controller.listTabs().tabs.find(candidate => candidate.id === tabId);
  if (!tab) throw new BrowserAutomationError('NOT_FOUND', `Browser tab not found: ${tabId}`);
  return tab;
}

function cdpError(error: unknown): BrowserAutomationError {
  const message = error instanceof Error ? error.message : String(error);
  if (/not found|Could not find node|No node/i.test(message)) {
    return new BrowserAutomationError('NOT_FOUND', 'Browser element is no longer available');
  }
  if (/debugger is already attached|Another debugger/i.test(message)) {
    return new BrowserAutomationError('CONFLICT', 'Browser inspection or DevTools is already using this page');
  }
  return new BrowserAutomationError('INTERNAL_ERROR', 'Browser automation command failed');
}

// The host broker has a 35 second deadline. Include discovery, queueing and
// all batch steps in one budget, even for APIs that cannot be cancelled.
function commandTimeout(method: GianToolMethod, params: Record<string, unknown>): number {
  switch (method) {
    case 'browser.scroll': return 4_000;
    case 'browser.screenshot': return 5_000;
    case 'browser.wait': return Math.min(Number(params.timeout_ms ?? 10_000), 30_000) + 1_000;
    case 'browser.open':
    case 'browser.batch': return 32_000;
    default: return 10_000;
  }
}

class BrowserDeadline {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly expired: Promise<never>;
  private readonly timer: NodeJS.Timeout;

  constructor(method: GianToolMethod, timeout: number) {
    this.expired = new Promise((_, reject) => {
      this.signal.addEventListener('abort', () => reject(this.signal.reason), { once: true });
    });
    this.timer = setTimeout(() => {
      this.controller.abort(new BrowserAutomationError('TIMEOUT', `Timed out running ${method}`));
    }, timeout);
  }

  run<T>(operation: Promise<T>): Promise<T> {
    return Promise.race([operation, this.expired]);
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

type Cdp = Pick<Debugger, 'sendCommand'>;

async function withCdp<T>(
  contents: WebContents, deadline: BrowserDeadline, run: (debuggerApi: Cdp) => Promise<T>,
): Promise<T> {
  deadline.signal.throwIfAborted();
  const debuggerApi = contents.debugger;
  if (debuggerApi.isAttached()) {
    throw new BrowserAutomationError('CONFLICT', 'Browser inspection is already using this page');
  }
  try {
    debuggerApi.attach('1.3');
    return await deadline.run(run({
      sendCommand: async (...args) => {
        deadline.signal.throwIfAborted();
        return debuggerApi.sendCommand(...args);
      },
    }));
  } catch (error) {
    if (error instanceof BrowserAutomationError) throw error;
    throw cdpError(error);
  } finally {
    if (debuggerApi.isAttached()) debuggerApi.detach();
  }
}

async function resolveObjectId(debuggerApi: Cdp, backendNodeId: number): Promise<string> {
  const resolved = await debuggerApi.sendCommand('DOM.resolveNode', { backendNodeId }) as {
    object?: { objectId?: string };
  };
  const objectId = resolved.object?.objectId;
  if (!objectId) throw new BrowserAutomationError('NOT_FOUND', 'Browser element is no longer available');
  return objectId;
}

function keyDefinition(input: string): {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  modifiers: number;
} {
  const parts = input.split('+').map(part => part.trim()).filter(Boolean);
  const rawKey = parts.pop();
  if (!rawKey) throw new BrowserAutomationError('INVALID_ARGUMENT', 'Browser key is invalid');
  let modifiers = 0;
  for (const modifier of parts) {
    if (/^alt$/i.test(modifier)) modifiers |= 1;
    else if (/^(control|ctrl)$/i.test(modifier)) modifiers |= 2;
    else if (/^(meta|command|cmd)$/i.test(modifier)) modifiers |= 4;
    else if (/^shift$/i.test(modifier)) modifiers |= 8;
    else throw new BrowserAutomationError('INVALID_ARGUMENT', `Unsupported Browser key modifier: ${modifier}`);
  }
  const special: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    home: { key: 'Home', code: 'Home', keyCode: 36 },
    end: { key: 'End', code: 'End', keyCode: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  };
  const known = special[rawKey.toLowerCase()];
  if (known) return { ...known, modifiers };
  if ([...rawKey].length !== 1) {
    throw new BrowserAutomationError('INVALID_ARGUMENT', `Unsupported Browser key: ${rawKey}`);
  }
  const key = (modifiers & 8) !== 0 ? rawKey.toUpperCase() : rawKey;
  const upper = key.toUpperCase();
  return {
    key,
    code: /^[A-Z]$/.test(upper) ? `Key${upper}` : key,
    keyCode: upper.charCodeAt(0),
    ...((modifiers & (1 | 2 | 4)) === 0 ? { text: key } : {}),
    modifiers,
  };
}

export class BrowserAutomationService {
  private readonly snapshots = new Map<string, BrowserSnapshotRecord>();
  private readonly snapshotTrees = new Map<string, string>();
  private readonly operationTails = new Map<string, Promise<void>>();
  private readonly pending = new Set<{ sessionId: string | null; ended: boolean }>();

  constructor(
    private readonly controller: BrowserController,
    private readonly agentBrowser?: AgentBrowserDriver,
  ) {}

  async status(): Promise<{ driver: 'agent-browser' | 'legacy-cdp'; binary?: string; note?: string }> {
    return this.agentBrowser?.status() ?? { driver: 'legacy-cdp', note: 'agent-browser is not configured' };
  }

  endSession(sessionId: string): void {
    for (const request of this.pending) {
      if (request.sessionId === sessionId) request.ended = true;
    }
    this.controller.endSession(sessionId);
  }

  async call<M extends GianToolMethod>(
    method: M,
    params: GianToolMethodParams[M],
    actor: { callerId: string; sessionId: string | null },
  ): Promise<GianToolMethodData[M]> {
    if (!isBrowserToolMethod(method)) {
      throw new BrowserAutomationError('INVALID_ARGUMENT', `Unsupported Browser method: ${method}`);
    }
    const input = params as Record<string, unknown>;
    const deadline = new BrowserDeadline(method, commandTimeout(method, input));
    const request = { sessionId: actor.sessionId, ended: false };
    this.pending.add(request);
    const checkSession = () => {
      deadline.signal.throwIfAborted();
      if (request.ended) throw new BrowserAutomationError('SESSION_CLOSED', 'Browser session ended');
    };
    try {
      if (method === 'browser.tabs') {
        const status = await deadline.run(this.status());
        return {
          ...this.controller.listTabs(),
          driver: status.driver,
          ...(status.note ? { driver_note: status.note } : {}),
        } as GianToolMethodData[M];
      }
      const useAgentBrowser = !!(this.agentBrowser && actor.sessionId && await deadline.run(this.agentBrowser.available()));
      checkSession();
      let tabId = typeof input.tab_id === 'string' ? input.tab_id : '';
      if (method === 'browser.open' && !tabId) {
        tabId = this.controller.createTab({
          sourceSessionId: actor.sessionId,
          activate: input.activate !== false,
        }, 'automation').id;
      }
      // Both drivers control the same WebContents. Serialize only that tab.
      return await deadline.run(this.serialize(tabId, async () => {
        checkSession();
        pageSnapshot(this.controller, tabId);
        // Composer captures share this service but represent the user.
        const action = actor.callerId === 'browser-panel' ? undefined : {
          actorId: actor.callerId, sessionId: actor.sessionId, method,
        };
        let lease: BrowserControlLease;
        try {
          lease = this.controller.acquireControl(tabId, `tool:${actor.callerId}`, action);
        } catch {
          throw new BrowserAutomationError('CONFLICT', `Browser tab is controlled by another actor: ${tabId}`);
        }
        try {
          return await deadline.run(this.dispatch(method, params, {
            tabId, agentSession: useAgentBrowser ? actor.sessionId : null, lease, action, checkSession, deadline,
          }));
        } finally {
          this.controller.releaseControl(lease, 'command');
        }
      }));
    } finally {
      deadline.dispose();
      this.pending.delete(request);
    }
  }

  private serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operationTails.get(key) ?? Promise.resolve();
    const run = previous.then(operation);
    const tail = run.then(() => undefined, () => undefined);
    this.operationTails.set(key, tail);
    void tail.finally(() => {
      if (this.operationTails.get(key) === tail) this.operationTails.delete(key);
    });
    return run;
  }

  private async dispatch<M extends GianToolMethod>(
    method: M,
    params: GianToolMethodParams[M],
    context: {
      tabId: string;
      agentSession: string | null;
      lease: BrowserControlLease;
      action: BrowserAgentAction | undefined;
      checkSession: () => void;
      deadline: BrowserDeadline;
    },
  ): Promise<GianToolMethodData[M]> {
    const { tabId, agentSession, lease, action, checkSession, deadline } = context;
    let result: unknown;
    if (this.agentBrowser && agentSession) {
      if (method === 'browser.close') {
        this.snapshots.delete(tabId);
        this.controller.closeTab(tabId);
        result = { tab_id: tabId, closed: true, driver: 'agent-browser' };
      } else {
        try {
          const agentResult = await this.agentBrowser.call(
            tabId,
            method as Extract<GianToolMethod, `browser.${string}`>,
            params as Record<string, unknown>,
            { sessionId: agentSession, signal: deadline.signal },
            async (step, run) => {
              checkSession();
              if (method === 'browser.batch' && action) {
                this.controller.recordAgentAction(lease, { ...action, method: step });
              }
              const { contents } = this.controller.automationPage(tabId);
              await this.ready(deadline, tabId, step);
              return withBrowserCursor(contents, step, async () => {
                checkSession();
                return run();
              });
            },
          );
          if (method === 'browser.open' || method === 'browser.go_back' || method === 'browser.reload') {
            this.snapshots.delete(tabId);
            result = { tab: pageSnapshot(this.controller, tabId), ...agentResult };
          } else if (method === 'browser.snapshot') {
            const { reference } = this.controller.automationPage(tabId);
            const state = this.controller.getState(tabId);
            result = {
              page_generation: reference.pageGeneration,
              url: state.url,
              title: state.title,
              ...agentResult,
            };
          } else {
            result = agentResult;
          }
        } catch (error) {
          if (error instanceof AgentBrowserDriverError) {
            throw new BrowserAutomationError(error.code, error.message);
          }
          throw error;
        }
      }
      return result as GianToolMethodData[M];
    }
    await this.ready(deadline, tabId, method);
    switch (method) {
      case 'browser.open': result = { ...await this.open(deadline, tabId, params as GianToolMethodParams['browser.open']), driver: 'legacy-cdp' }; break;
      case 'browser.snapshot': result = await this.snapshot(deadline, tabId, params as GianToolMethodParams['browser.snapshot']); break;
      case 'browser.scroll': result = await this.scroll(deadline, tabId, params as GianToolMethodParams['browser.scroll']); break;
      case 'browser.diagnostics':
        result = { tab_id: tabId, diagnostics: {}, driver: 'legacy-cdp', note: 'Diagnostics require agent-browser' };
        break;
      case 'browser.batch':
        throw new BrowserAutomationError('PRECONDITION_FAILED', 'browser.batch requires agent-browser');
      case 'browser.click': result = await this.click(deadline, tabId, params as GianToolMethodParams['browser.click']); break;
      case 'browser.fill': result = await this.fill(deadline, tabId, params as GianToolMethodParams['browser.fill']); break;
      case 'browser.press': result = await this.press(deadline, tabId, params as GianToolMethodParams['browser.press']); break;
      case 'browser.wait': result = await this.wait(deadline, tabId, params as GianToolMethodParams['browser.wait']); break;
      case 'browser.evaluate': result = await this.evaluate(deadline, tabId, params as GianToolMethodParams['browser.evaluate']); break;
      case 'browser.screenshot': result = await this.screenshot(deadline, tabId, params as GianToolMethodParams['browser.screenshot']); break;
      case 'browser.go_back': result = { tab: this.afterNavigation(tabId, () => this.controller.goBack(tabId)) }; break;
      case 'browser.reload': {
        const reload = params as GianToolMethodParams['browser.reload'];
        result = { tab: this.afterNavigation(tabId, () => this.controller.reload(tabId, reload.ignore_cache === true)) };
        break;
      }
      case 'browser.close':
        this.snapshots.delete(tabId);
        this.controller.closeTab(tabId);
        result = { tab_id: tabId, closed: true };
        break;
      default: throw new BrowserAutomationError('INVALID_ARGUMENT', `Unsupported Browser method: ${method}`);
    }
    return result as GianToolMethodData[M];
  }

  /** The one place for both drivers: the page can take input before anything is sent to it. */
  private async ready(deadline: BrowserDeadline, tabId: string, method: string): Promise<void> {
    if (!NEEDS_READY_PAGE.has(method)) return;
    const { contents, backgroundViewport } = this.controller.automationPage(tabId);
    if (!contents.getURL()) throw new BrowserAutomationError('PRECONDITION_FAILED', 'Open a page in this Browser tab first');
    // agent-browser's connection keeps the debugger between two commands.
    if (contents.debugger.isAttached()) {
      await deadline.run(readyBrowserPage(contents.debugger, backgroundViewport).catch(error => { throw cdpError(error); }));
    } else await withCdp(contents, deadline, cdp => readyBrowserPage(cdp, backgroundViewport));
  }

  private async open(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.open'],
  ): Promise<GianToolMethodData['browser.open']> {
    const state = await this.controller.navigate(tabId, params.url, deadline.signal);
    if (state.error) throw new BrowserAutomationError('INVALID_ARGUMENT', state.error);
    return { tab: pageSnapshot(this.controller, tabId) };
  }

  private async snapshot(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.snapshot'],
  ): Promise<GianToolMethodData['browser.snapshot']> {
    const { reference, contents } = this.controller.automationPage(tabId);
    if (!contents.getURL() || contents.getURL() === 'about:blank') {
      throw new BrowserAutomationError('PRECONDITION_FAILED', 'Open a page before taking a Browser snapshot');
    }
    await clearBrowserCursor(contents);
    const maxNodes = params.max_nodes ?? 500;
    const response = await withCdp(contents, deadline, async debuggerApi => {
      await debuggerApi.sendCommand('Accessibility.enable');
      return debuggerApi.sendCommand('Accessibility.getFullAXTree') as Promise<{ nodes?: AxNode[] }>;
    });
    if (!this.controller.resolvePage(reference)) {
      throw new BrowserAutomationError('PRECONDITION_FAILED', 'Browser page changed while taking the snapshot');
    }
    const nodes = Array.isArray(response.nodes) ? response.nodes : [];
    const byId = new Map(nodes.map(node => [node.nodeId, node]));
    const children = new Set(nodes.flatMap(node => node.childIds ?? []));
    const roots = nodes.filter(node => !children.has(node.nodeId));
    const orderedRoots = roots.length > 0 ? roots : nodes.slice(0, 1);
    const refs = new Map<string, BrowserSnapshotReference>();
    const lines: string[] = [];
    let visited = 0;
    let truncated = false;
    let textBytes = 0;
    const stack = orderedRoots.slice().reverse().map(node => ({ node, depth: 0 }));
    while (stack.length > 0) {
      const current = stack.pop()!;
      const node = current.node;
      if (visited >= maxNodes) {
        truncated = true;
        break;
      }
      visited += 1;
      const role = compactText(axString(node.role), 80) || 'unknown';
      const name = axString(node.name);
      const value = axString(node.value);
      const description = axString(node.description);
      const interactive = INTERACTIVE_ROLES.has(role.toLowerCase()) || isFocusable(node);
      if (params.max_depth !== undefined && current.depth > params.max_depth) continue;
      if (!node.ignored && (role !== 'none' || name || value) && (!params.interactive_only || interactive)) {
        const actionable = typeof node.backendDOMNodeId === 'number' && interactive;
        const ref = actionable ? `@e${refs.size + 1}` : null;
        if (ref) refs.set(ref, { backendNodeId: node.backendDOMNodeId! });
        const details = [
          name ? quoted(name) : '',
          ref ? `[ref=${ref}]` : '',
          value && role.toLowerCase() !== 'textbox' ? `value=${quoted(value)}` : '',
          description ? `description=${quoted(description)}` : '',
        ].filter(Boolean).join(' ');
        const line = `${'  '.repeat(Math.min(current.depth, 12))}- ${role}${details ? ` ${details}` : ''}`;
        const lineBytes = Buffer.byteLength(line) + (lines.length ? 1 : 0);
        if (textBytes + lineBytes > MAX_SNAPSHOT_TEXT) {
          truncated = true;
          break;
        }
        lines.push(line);
        textBytes += lineBytes;
      }
      const childDepth = node.ignored ? current.depth : current.depth + 1;
      for (const childId of [...(node.childIds ?? [])].reverse()) {
        const child = byId.get(childId);
        if (child) stack.push({ node: child, depth: childDepth });
      }
    }
    const id = `browser-snapshot-${randomUUID()}`;
    const fullTree = boundSnapshot(lines.join('\n'), maxNodes).tree;
    const tree = params.diff && this.snapshotTrees.has(tabId)
      ? diffLines(this.snapshotTrees.get(tabId)!, fullTree)
      : fullTree;
    this.snapshotTrees.set(tabId, fullTree);
    this.snapshots.set(tabId, { id, page: reference, refs });
    return {
      tab_id: tabId,
      page_generation: reference.pageGeneration,
      snapshot_id: id,
      url: contents.getURL(),
      title: contents.getTitle(),
      tree,
      truncated,
      ...(params.diff ? { diff: true } : {}),
      driver: 'legacy-cdp',
    };
  }

  private reference(tabId: string, snapshotId: string, ref: string): {
    page: GianBrowserPageReference;
    backendNodeId: number;
    contents: WebContents;
  } {
    const snapshot = this.snapshots.get(tabId);
    if (!snapshot || snapshot.id !== snapshotId) {
      throw new BrowserAutomationError('PRECONDITION_FAILED', 'Browser snapshot is stale; take a new snapshot');
    }
    const target = snapshot.refs.get(ref);
    if (!target) throw new BrowserAutomationError('NOT_FOUND', `Browser element ref not found: ${ref}`);
    const contents = this.controller.resolvePage(snapshot.page);
    if (!contents) {
      throw new BrowserAutomationError('PRECONDITION_FAILED', 'Browser page changed; take a new snapshot');
    }
    return { page: snapshot.page, backendNodeId: target.backendNodeId, contents };
  }

  private async click(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.click'],
  ): Promise<GianToolMethodData['browser.click']> {
    const target = this.reference(tabId, params.snapshot_id, params.ref);
    await withCdp(target.contents, deadline, async debuggerApi => {
      const objectId = await resolveObjectId(debuggerApi, target.backendNodeId);
      await debuggerApi.sendCommand('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function(){ this.scrollIntoView({block:"center",inline:"center",behavior:"instant"}); }',
      });
      const response = await debuggerApi.sendCommand('DOM.getBoxModel', {
        backendNodeId: target.backendNodeId,
      }) as { model?: { border?: number[]; content?: number[] } };
      const quad = response.model?.border ?? response.model?.content;
      if (!quad || quad.length < 8) {
        throw new BrowserAutomationError('NOT_FOUND', 'Browser element has no clickable layout box');
      }
      const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
      const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
      await showBrowserCursor(target.contents, 'browser.click', { x, y });
      // A hidden page answers a move only seconds later, but at once when a press follows it.
      void debuggerApi.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }).catch(() => {});
      const { result } = await debuggerApi.sendCommand('Runtime.callFunctionOn', {
        objectId, functionDeclaration: CLICK_BLOCKED_BY, arguments: [{ value: x }, { value: y }], returnByValue: true,
      }) as { result?: { value?: unknown } };
      if (typeof result?.value === 'string' && result.value) {
        throw new BrowserAutomationError(
          'PRECONDITION_FAILED',
          result.value === 'disabled' ? 'The element is disabled. Nothing was clicked.'
            : `Something covers the element: ${compactText(result.value, 120)}. Nothing was clicked. Close it or click it instead, then take a new snapshot.`,
        );
      }
      const button = (type: string) => debuggerApi.sendCommand('Input.dispatchMouseEvent', {
        type, x, y, button: 'left', clickCount: 1,
      });
      const arrived = await sendBrowserInput(
        target.contents, 'pointerdown', () => button('mousePressed'), () => button('mouseReleased'),
      );
      if (!arrived) throw new BrowserAutomationError('PRECONDITION_FAILED', inputNotReceived('pointerdown'));
    });
    return { tab_id: tabId, clicked: true, url: this.controller.getState(tabId).url, status: 'clicked', driver: 'legacy-cdp' };
  }

  private async fill(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.fill'],
  ): Promise<GianToolMethodData['browser.fill']> {
    const target = this.reference(tabId, params.snapshot_id, params.ref);
    await withCdp(target.contents, deadline, async debuggerApi => {
      const objectId = await resolveObjectId(debuggerApi, target.backendNodeId);
      const response = await debuggerApi.sendCommand('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(text){
          this.scrollIntoView({block:'center',inline:'center'});
          this.focus();
          const { left, top, width, height } = this.getBoundingClientRect();
          if (this.isContentEditable) this.textContent = text;
          else if (this instanceof HTMLInputElement) {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (!setter) return false;
            setter.call(this, text);
          } else if (this instanceof HTMLTextAreaElement) {
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
            if (!setter) return false;
            setter.call(this, text);
          } else return false;
          this.dispatchEvent(new InputEvent('input', {bubbles:true,inputType:'insertText',data:text}));
          this.dispatchEvent(new Event('change', {bubbles:true}));
          return { x: left + width / 2, y: top + height / 2, width, height };
        }`,
        arguments: [{ value: params.text }],
        returnByValue: true,
      }) as { result?: { value?: false | { x: number; y: number; width: number; height: number } } };
      if (!response.result?.value) {
        throw new BrowserAutomationError('INVALID_ARGUMENT', 'Browser element is not editable');
      }
      await showBrowserCursor(target.contents, 'browser.fill', response.result.value);
    });
    return { tab_id: tabId, filled: true, url: this.controller.getState(tabId).url, status: 'filled', driver: 'legacy-cdp' };
  }

  private async press(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.press'],
  ): Promise<GianToolMethodData['browser.press']> {
    const target = params.ref && params.snapshot_id
      ? this.reference(tabId, params.snapshot_id, params.ref)
      : null;
    const contents = target?.contents ?? this.controller.automationPage(tabId).contents;
    const key = keyDefinition(params.key);
    await withCdp(contents, deadline, async debuggerApi => {
      if (target) {
        const objectId = await resolveObjectId(debuggerApi, target.backendNodeId);
        await debuggerApi.sendCommand('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function(){ this.scrollIntoView({block:"center",inline:"center"}); this.focus(); }',
        });
      }
      await showBrowserCursor(contents, 'browser.press');
      const event = {
        key: key.key,
        code: key.code,
        windowsVirtualKeyCode: key.keyCode,
        nativeVirtualKeyCode: key.keyCode,
        modifiers: key.modifiers,
        ...(key.text !== undefined ? { text: key.text, unmodifiedText: key.text } : {}),
      };
      const down = () => debuggerApi.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
      const up = () => debuggerApi.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event, text: '' });
      if (takesKey(key.modifiers)) {
        if (!await sendBrowserInput(contents, 'keydown', down, up)) throw new BrowserAutomationError('PRECONDITION_FAILED', inputNotReceived('keydown'));
      } else {
        await down();
        await up();
      }
    });
    return { tab_id: tabId, pressed: params.key, url: this.controller.getState(tabId).url, status: 'pressed', driver: 'legacy-cdp' };
  }

  private async scroll(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.scroll'],
  ): Promise<GianToolMethodData['browser.scroll']> {
    const target = params.ref ? this.reference(tabId, this.snapshots.get(tabId)?.id ?? '', params.ref) : null;
    const { contents, backgroundViewport } = this.controller.automationPage(tabId);
    const deltaX = params.delta_x ?? 0;
    const deltaY = params.delta_y ?? 0;
    const point = { x: 0, y: 0 };
    await showBrowserCursor(contents, 'browser.scroll', point);
    await withCdp(contents, deadline, async debuggerApi => {
      if (backgroundViewport) {
        return withBackgroundViewport(debuggerApi, backgroundViewport, async () => {
          const objectId = target ? await resolveObjectId(debuggerApi, target.backendNodeId) : undefined;
          await scrollBackgroundPage(debuggerApi, deltaX, deltaY, objectId);
        });
      }
      if (await isHiddenPage(debuggerApi)) return scrollBackgroundPage(debuggerApi, deltaX, deltaY);
      await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseWheel', ...point, deltaX, deltaY,
      });
    });
    return {
      tab_id: tabId, delta_x: deltaX, delta_y: deltaY,
      url: this.controller.getState(tabId).url, status: 'scrolled', driver: 'legacy-cdp',
    };
  }

  private async wait(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.wait'],
  ): Promise<GianToolMethodData['browser.wait']> {
    const condition = params.condition ?? 'load';
    const timeout = params.timeout_ms ?? 10_000;
    const contents = this.controller.automationPage(tabId).contents;
    const endTime = Date.now() + timeout;
    while (Date.now() <= endTime) {
      deadline.signal.throwIfAborted();
      if (contents.isDestroyed()) throw new BrowserAutomationError('PRECONDITION_FAILED', 'Browser page closed while waiting');
      if (condition === 'load') {
        if (!contents.isLoading()) return { tab_id: tabId, condition, satisfied: true };
      } else {
        const expected = params.text!;
        const found = await contents.executeJavaScript(
          `Boolean(document.body?.innerText?.includes(${JSON.stringify(expected)}))`,
          true,
        ).catch(() => false) as boolean;
        if (found) return { tab_id: tabId, condition, satisfied: true };
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new BrowserAutomationError('TIMEOUT', `Timed out waiting for Browser ${condition}`);
  }

  private async evaluate(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.evaluate'],
  ): Promise<GianToolMethodData['browser.evaluate']> {
    const contents = this.controller.automationPage(tabId).contents;
    await clearBrowserCursor(contents);
    const value = await withCdp(contents, deadline, async debuggerApi => {
      const response = await debuggerApi.sendCommand('Runtime.evaluate', {
        expression: params.expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: 5_000,
        disableBreaks: true,
      }) as {
        result?: { value?: unknown; unserializableValue?: string; description?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
      if (response.exceptionDetails) {
        throw new BrowserAutomationError(
          'INVALID_ARGUMENT',
          compactText(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'Browser evaluation failed', 1_000),
        );
      }
      return response.result?.value
        ?? response.result?.unserializableValue
        ?? response.result?.description
        ?? null;
    });
    let encoded: string;
    try {
      encoded = JSON.stringify(value);
    } catch {
      throw new BrowserAutomationError('INVALID_ARGUMENT', 'Browser evaluation result is not serializable');
    }
    if (Buffer.byteLength(encoded ?? 'null') > MAX_EVALUATION_BYTES) {
      throw new BrowserAutomationError('INVALID_ARGUMENT', 'Browser evaluation result exceeds 256 KiB');
    }
    return { tab_id: tabId, value };
  }

  private async screenshot(
    deadline: BrowserDeadline,
    tabId: string,
    params: GianToolMethodParams['browser.screenshot'],
  ): Promise<GianToolMethodData['browser.screenshot']> {
    const { contents, backgroundViewport } = this.controller.automationPage(tabId);
    await clearBrowserCursor(contents);
    deadline.signal.throwIfAborted();
    let image = backgroundViewport
      ? await withCdp(contents, deadline, cdp => withBackgroundViewport(cdp, backgroundViewport, async () => {
        const { data } = await cdp.sendCommand('Page.captureScreenshot', { format: 'png' });
        const { nativeImage } = await import('electron');
        return nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
      }))
      : await contents.capturePage().catch(() => null);
    if (!image || image.isEmpty()) throw new BrowserAutomationError('PRECONDITION_FAILED', 'Browser page has no frame available');
    const requestedWidth = params.max_width ?? 1_600;
    if (image.getSize().width > requestedWidth) image = image.resize({ width: requestedWidth, quality: 'good' });
    let png = image.toPNG();
    while (png.byteLength > MAX_SCREENSHOT_BYTES && image.getSize().width > 320) {
      image = image.resize({ width: Math.max(320, Math.floor(image.getSize().width * 0.75)), quality: 'good' });
      png = image.toPNG();
    }
    if (png.byteLength > MAX_SCREENSHOT_BYTES) {
      throw new BrowserAutomationError('INTERNAL_ERROR', 'Browser screenshot exceeds the 4 MiB response limit');
    }
    const size = image.getSize();
    return {
      tab_id: tabId,
      mime_type: 'image/png',
      base64: png.toString('base64'),
      driver: 'legacy-cdp',
      width: size.width,
      height: size.height,
    };
  }

  private afterNavigation(tabId: string, navigate: () => unknown): GianBrowserTabSnapshot {
    navigate();
    this.snapshots.delete(tabId);
    return pageSnapshot(this.controller, tabId);
  }
}
