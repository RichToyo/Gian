import { execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { access, mkdir, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type {
  GianToolErrorCode,
  GianToolMethod,
  GianToolMethodParams,
} from '@gian/shared';

export const AGENT_BROWSER_VERSION = '0.45.1';
const MAX_SNAPSHOT_TEXT = 128 * 1024;
const MAX_OUTPUT_BYTES = 6 * 1024 * 1024;
// A helper without work ends by itself. The next command starts it again.
const HELPER_IDLE_MS = 10 * 60_000;

export interface AgentBrowserExecution {
  code: number;
  stdout: string;
  stderr: string;
}

export interface AgentBrowserDriverOptions {
  cdpEndpoint: (tabId: string) => string;
  artifactDirectory: string;
  resourcesDirectory?: string;
  env?: NodeJS.ProcessEnv;
  execute?: (binary: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<AgentBrowserExecution>;
}

interface CliResult {
  success?: boolean;
  data?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

export class AgentBrowserDriverError extends Error {
  constructor(readonly code: GianToolErrorCode, message: string) {
    super(message);
    this.name = 'AgentBrowserDriverError';
  }
}

export class AgentBrowserDriver {
  private resolution: Promise<{ binary: string | null; note?: string }> | null = null;
  private readonly snapshots = new Map<string, { id: string; tree: string }>();

  constructor(private readonly options: AgentBrowserDriverOptions) {}

  async status(): Promise<{ driver: 'agent-browser' | 'legacy-cdp'; binary?: string; note?: string }> {
    const resolved = await this.resolve();
    return resolved.binary
      ? { driver: 'agent-browser', binary: resolved.binary }
      : { driver: 'legacy-cdp', note: resolved.note ?? `Install agent-browser ${AGENT_BROWSER_VERSION} to enable the agent-browser driver` };
  }

  async available(): Promise<boolean> {
    return !!(await this.resolve()).binary;
  }

  async call(
    tabId: string,
    method: Extract<GianToolMethod, `browser.${string}`>,
    params: Record<string, unknown>,
    actor: { sessionId: string; signal?: AbortSignal },
    aroundOperation?: (method: string, run: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const binary = (await this.resolve()).binary;
    if (!binary) throw new AgentBrowserDriverError('EXECUTOR_NOT_READY', 'agent-browser is not installed');
    // Each batch step has its own input window. A snapshot between two
    // actions must run with the cursor and all input listeners removed.
    const execute = (name: string, input: Record<string, unknown>) => {
      const run = () => this.operation(binary, tabId, name, input, actor);
      return aroundOperation ? aroundOperation(name, run) : run();
    };
    if (method === 'browser.batch') {
      const input = params as unknown as GianToolMethodParams['browser.batch'];
      const results: Array<Record<string, unknown>> = [];
      for (const operation of input.operations) {
        actor.signal?.throwIfAborted();
        try {
          const data = await execute(operation.method, {
            ...operation.params,
            tab_id: tabId,
          });
          results.push({ method: operation.method, ok: true, data });
        } catch (error) {
          const normalized = normalizeError(error);
          results.push({ method: operation.method, ok: false, error: { code: normalized.code, message: normalized.message } });
          if (input.stop_on_error) break;
        }
      }
      return { tab_id: tabId, results, driver: 'agent-browser' };
    }
    return execute(method, params);
  }

  private async operation(
    binary: string,
    tabId: string,
    method: string,
    params: Record<string, unknown>,
    actor: { sessionId: string; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const run = async (args: string[]) => {
      actor.signal?.throwIfAborted();
      const data = await this.execute(binary, tabId, actor.sessionId, args, actor.signal);
      actor.signal?.throwIfAborted();
      return data;
    };
    switch (method) {
      case 'browser.open': {
        const input = params as unknown as GianToolMethodParams['browser.open'];
        await run(['open', input.url]);
        return { url: await this.currentUrl(run), status: 'opened', driver: 'agent-browser' };
      }
      case 'browser.snapshot': return this.snapshot(tabId, params as unknown as GianToolMethodParams['browser.snapshot'], run);
      case 'browser.click': {
        const input = params as unknown as GianToolMethodParams['browser.click'];
        this.checkSnapshot(tabId, input.snapshot_id);
        await run(['click', input.ref]);
        return { tab_id: tabId, clicked: true, url: await this.currentUrl(run), status: 'clicked', driver: 'agent-browser' };
      }
      case 'browser.fill': {
        const input = params as unknown as GianToolMethodParams['browser.fill'];
        this.checkSnapshot(tabId, input.snapshot_id);
        await run(['fill', input.ref, '--', input.text]);
        return { tab_id: tabId, filled: true, url: await this.currentUrl(run), status: 'filled', driver: 'agent-browser' };
      }
      case 'browser.press': {
        const input = params as unknown as GianToolMethodParams['browser.press'];
        if (input.ref) {
          this.checkSnapshot(tabId, input.snapshot_id!);
          await run(['focus', input.ref]);
        }
        await run(['press', input.key]);
        return { tab_id: tabId, pressed: input.key, url: await this.currentUrl(run), status: 'pressed', driver: 'agent-browser' };
      }
      case 'browser.wait': {
        const input = params as unknown as GianToolMethodParams['browser.wait'];
        const condition = input.condition ?? 'load';
        const args = condition === 'text' ? ['wait', '--text', input.text!] : ['wait', '--load', 'load'];
        args.push('--timeout', String(input.timeout_ms ?? 10_000));
        await run(args);
        return { tab_id: tabId, condition, satisfied: true, driver: 'agent-browser' };
      }
      case 'browser.evaluate': {
        const input = params as unknown as GianToolMethodParams['browser.evaluate'];
        const data = await run(['eval', input.expression]);
        const value = isRecord(data) && 'result' in data ? data['result'] : data;
        if (Buffer.byteLength(JSON.stringify(value) ?? 'null') > 256 * 1024) {
          throw new AgentBrowserDriverError('INVALID_ARGUMENT', 'Browser evaluation result exceeds 256 KiB');
        }
        return { tab_id: tabId, value, driver: 'agent-browser' };
      }
      case 'browser.screenshot': return this.screenshot(tabId, actor.sessionId, run);
      case 'browser.go_back':
        await run(['back']);
        return { url: await this.currentUrl(run), status: 'navigated_back', driver: 'agent-browser' };
      case 'browser.reload':
        await run(params['ignore_cache'] === true ? ['eval', 'location.reload(true)'] : ['reload']);
        return { url: await this.currentUrl(run), status: 'reloaded', driver: 'agent-browser' };
      case 'browser.scroll': return this.scroll(tabId, params, run);
      case 'browser.diagnostics': return this.diagnostics(tabId, params, run);
      default: throw new AgentBrowserDriverError('INVALID_ARGUMENT', `Unsupported agent-browser operation: ${method}`);
    }
  }

  private async snapshot(
    tabId: string,
    params: GianToolMethodParams['browser.snapshot'],
    run: (args: string[]) => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const args = ['snapshot'];
    if (params.interactive_only) args.push('--interactive');
    if (params.max_depth !== undefined) args.push('--depth', String(params.max_depth));
    if (params.subtree) args.push('--selector', params.subtree);
    const data = await run(args);
    const record = isRecord(data) ? data : {};
    const source = typeof record['snapshot'] === 'string' ? record['snapshot'] : typeof data === 'string' ? data : '';
    const bounded = boundSnapshot(source, params.max_nodes ?? 500);
    const previous = this.snapshots.get(tabId);
    const tree = params.diff && previous ? diffLines(previous.tree, bounded.tree) : bounded.tree;
    const id = `browser-snapshot-${randomUUID()}`;
    this.snapshots.set(tabId, { id, tree: bounded.tree });
    return {
      tab_id: tabId,
      snapshot_id: id,
      tree,
      truncated: bounded.truncated,
      ...(params.diff ? { diff: true } : {}),
      refs: record['refs'] ?? {},
      driver: 'agent-browser',
    };
  }

  private async screenshot(
    tabId: string,
    sessionId: string,
    run: (args: string[]) => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const directory = join(this.options.artifactDirectory, createHash('sha256').update(sessionId).digest('hex').slice(0, 24));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${randomUUID()}.png`);
    await run(['screenshot', path]);
    const png = await readFile(path);
    const size = pngSize(png);
    if (!size) throw new AgentBrowserDriverError('INTERNAL_ERROR', 'agent-browser did not produce a valid PNG screenshot');
    return { tab_id: tabId, path, width: size.width, height: size.height, mime: 'image/png', driver: 'agent-browser' };
  }

  private async scroll(
    tabId: string,
    params: Record<string, unknown>,
    run: (args: string[]) => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const deltaX = Number(params['delta_x'] ?? 0);
    const deltaY = Number(params['delta_y'] ?? 0);
    const selector = typeof params['ref'] === 'string' ? ['--selector', params['ref']] : [];
    if (deltaX !== 0) await run(['scroll', deltaX > 0 ? 'right' : 'left', String(Math.abs(deltaX)), ...selector]);
    if (deltaY !== 0) await run(['scroll', deltaY > 0 ? 'down' : 'up', String(Math.abs(deltaY)), ...selector]);
    return { tab_id: tabId, delta_x: deltaX, delta_y: deltaY, url: await this.currentUrl(run), status: 'scrolled', driver: 'agent-browser' };
  }

  private async diagnostics(
    tabId: string,
    params: Record<string, unknown>,
    run: (args: string[]) => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const requested = typeof params['kind'] === 'string' ? [params['kind']] : ['console', 'network', 'errors'];
    const clear = params['clear'] === true ? ['--clear'] : [];
    const diagnostics: Record<string, unknown> = {};
    for (const kind of requested) {
      diagnostics[kind] = await run(kind === 'network' ? ['network', 'requests', ...clear] : [kind, ...clear]);
      const limit = Number(params['limit'] ?? 100);
      diagnostics[kind] = boundDiagnostic(diagnostics[kind], limit);
    }
    return { tab_id: tabId, diagnostics, driver: 'agent-browser' };
  }

  private async currentUrl(run: (args: string[]) => Promise<unknown>): Promise<string> {
    // What came before has happened. A page that closed itself on it has no address any more.
    const data = await run(['get', 'url']).catch(error => {
      if (error instanceof AgentBrowserDriverError) return '';
      throw error;
    });
    if (typeof data === 'string') return data;
    if (isRecord(data)) {
      for (const key of ['url', 'value', 'result']) if (typeof data[key] === 'string') return data[key];
    }
    return '';
  }

  private checkSnapshot(tabId: string, snapshotId: string): void {
    if (this.snapshots.get(tabId)?.id !== snapshotId) {
      throw new AgentBrowserDriverError('PRECONDITION_FAILED', 'Browser snapshot is stale; take a new snapshot');
    }
  }

  private async execute(binary: string, tabId: string, sessionId: string, args: string[], signal?: AbortSignal): Promise<unknown> {
    const result = await (this.options.execute ?? executeFile)(
      binary,
      ['--cdp', this.options.cdpEndpoint(tabId), '--session', helperName(sessionId, tabId), '--pin-tab', '--json', ...args],
      35_000, signal,
    );
    if (Buffer.byteLength(result.stdout) > MAX_OUTPUT_BYTES) {
      throw new AgentBrowserDriverError('INTERNAL_ERROR', 'agent-browser output exceeds the response limit');
    }
    let parsed: CliResult;
    try {
      parsed = JSON.parse(result.stdout) as CliResult;
    } catch {
      throw new AgentBrowserDriverError('INTERNAL_ERROR', compactError(result.stderr || result.stdout || 'agent-browser returned invalid JSON'));
    }
    if (result.code !== 0 || parsed.success === false) {
      const message = compactError(stringifyError(parsed.error) || result.stderr || 'agent-browser command failed');
      if (/unknown ref/i.test(message)) {
        throw new AgentBrowserDriverError('PRECONDITION_FAILED', 'Browser snapshot is stale; take a new snapshot');
      }
      throw new AgentBrowserDriverError(/timed? ?out/i.test(message) ? 'TIMEOUT' : /not found|no element|stale/i.test(message) ? 'NOT_FOUND' : 'INTERNAL_ERROR', message);
    }
    return parsed.data ?? parsed;
  }

  private resolve(): Promise<{ binary: string | null; note?: string }> {
    this.resolution ??= resolveAgentBrowserBinary(this.options);
    return this.resolution;
  }
}

// agent-browser keeps a helper process for each name, with one connection and
// the numbers of one snapshot. Every tab has an address of its own here, so a
// helper shared by two tabs loses both each time the agent changes the tab.
function helperName(sessionId: string, tabId: string): string {
  return createHash('sha256').update(JSON.stringify([sessionId, tabId])).digest('hex').slice(0, 24);
}

async function resolveAgentBrowserBinary(options: AgentBrowserDriverOptions): Promise<{ binary: string | null; note?: string }> {
  const env = options.env ?? process.env;
  const candidates = [
    env.GIAN_AGENT_BROWSER_BIN?.trim(),
    options.resourcesDirectory ? join(options.resourcesDirectory, 'runtime', 'agent-browser') : undefined,
    join(homedir(), '.gian', 'runtimes', 'agent-browser'),
    ...(env.PATH ?? '').split(delimiter).filter(Boolean).map(directory => join(directory, 'agent-browser')),
    '/opt/homebrew/bin/agent-browser',
    '/usr/local/bin/agent-browser',
  ].filter((candidate): candidate is string => !!candidate);
  const execute = options.execute ?? executeFile;
  for (const candidate of [...new Set(candidates)]) {
    try {
      if (candidate.includes('/')) await access(candidate, constants.X_OK);
      const version = await execute(candidate, ['--version'], 2_000);
      if (version.code === 0 && new RegExp(`\\b${AGENT_BROWSER_VERSION.replaceAll('.', '\\.')}\\b`).test(version.stdout)) {
        return { binary: candidate };
      }
    } catch {
      // Try the next managed or system location.
    }
  }
  return { binary: null, note: `agent-browser ${AGENT_BROWSER_VERSION} not found; using legacy-cdp` };
}

function executeFile(binary: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<AgentBrowserExecution> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, AGENT_BROWSER_IDLE_TIMEOUT_MS: String(HELPER_IDLE_MS) };
    execFile(binary, args, { timeout: timeoutMs, signal, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, env }, (error, stdout, stderr) => {
      if (error && !('code' in error)) {
        reject(error);
        return;
      }
      resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
    });
  });
}

export function boundSnapshot(source: string, maxNodes: number): { tree: string; truncated: boolean } {
  const lines = source.split('\n');
  const kept: string[] = [];
  let size = 0;
  let truncated = false;
  for (const line of lines) {
    if (kept.length >= maxNodes || size + Buffer.byteLength(line) + (kept.length ? 1 : 0) > MAX_SNAPSHOT_TEXT) {
      truncated = true;
      break;
    }
    kept.push(line);
    size += Buffer.byteLength(line) + (kept.length > 1 ? 1 : 0);
  }
  return { tree: kept.join('\n'), truncated };
}

export function diffLines(before: string, after: string): string {
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1;
  const output = [
    ...oldLines.slice(prefix, oldLines.length - suffix).map(line => `- ${line}`),
    ...newLines.slice(prefix, newLines.length - suffix).map(line => `+ ${line}`),
  ];
  return boundSnapshot(output.length ? output.join('\n') : 'No snapshot changes', 1_000).tree;
}

function boundDiagnostic(value: unknown, limit: number): unknown {
  if (Array.isArray(value)) return value.slice(-limit);
  if (isRecord(value)) {
    const bounded: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) bounded[key] = Array.isArray(item) ? item.slice(-limit) : item;
    return bounded;
  }
  return value;
}

function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringifyError(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value['message'] === 'string') return value['message'];
  return value === undefined ? '' : JSON.stringify(value);
}

function compactError(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 1_000);
}

function normalizeError(error: unknown): AgentBrowserDriverError {
  return error instanceof AgentBrowserDriverError
    ? error
    : new AgentBrowserDriverError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
}
