import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GianToolError } from '@gian/shared';
import {
  ComputerUseError,
  isComputerUseMethod,
  type ComputerUseMethod,
  type ComputerUseParams,
} from './computer-use.js';

export const COMPUTER_USE_BROKER_SOCKET_ENV = 'GIAN_DESKTOP_COMPUTER_BROKER_SOCKET';
export const COMPUTER_USE_BROKER_PATH = '/v1/computer-use';
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface ComputerUseBrokerCall {
  method: ComputerUseMethod | 'computer.configure';
  params: ComputerUseParams;
  actor: { callerId: string; sessionId: string };
}

export interface ComputerUseBrokerHandler {
  call(method: ComputerUseMethod, params: ComputerUseParams): Promise<unknown>;
  setEnabled?(enabled: boolean, restore?: boolean): void;
}

export function resolveComputerUseBrokerSocketPath(identity: string, temporaryDirectory = tmpdir()): string {
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return join(temporaryDirectory, `gian-computer-${digest}.sock`);
}

export class ComputerUseBroker {
  private server: Server | null = null;

  constructor(private readonly options: {
    socketPath: string;
    handler: () => ComputerUseBrokerHandler | null;
  }) {}

  async start(): Promise<void> {
    if (this.server) return;
    await mkdir(dirname(this.options.socketPath), { recursive: true, mode: 0o700 });
    await removeSocket(this.options.socketPath);
    const server = createServer((request, response) => { void this.handle(request, response); });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.options.socketPath);
      });
      await chmod(this.options.socketPath, 0o600);
    } catch (error) {
      this.server = null;
      server.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await removeSocket(this.options.socketPath);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    try {
      if (request.method !== 'POST' || request.url !== COMPUTER_USE_BROKER_PATH) {
        sendJson(response, 404, { ok: false, error: brokerError('NOT_FOUND', 'Computer broker route not found') });
        return;
      }
      const call = parseCall(await readJsonBody(request));
      if (!call) {
        sendJson(response, 400, { ok: false, error: brokerError('INVALID_ARGUMENT', 'Invalid Computer broker request') });
        return;
      }
      const handler = this.options.handler();
      if (!handler) {
        sendJson(response, 503, { ok: false, error: brokerError('EXECUTOR_NOT_READY', 'Computer Use is not available', true) });
        return;
      }
      if (call.method === 'computer.configure') {
        if (!handler.setEnabled) throw new ComputerUseError('EXECUTOR_NOT_READY', 'Computer Use control is not available');
        handler.setEnabled(call.params['enabled'] === true, call.params['restore'] === true);
        sendJson(response, 200, { ok: true, data: { enabled: call.params['enabled'] === true } });
        return;
      }
      const data = await handler.call(call.method, call.params);
      sendJson(response, 200, { ok: true, data });
    } catch (error) {
      const normalized = error instanceof ComputerUseError
        ? brokerError(error.code, error.message, error.code === 'TIMEOUT', error.details)
        : brokerError('INTERNAL_ERROR', 'Computer Use operation failed', true);
      sendJson(response, normalized.code === 'INTERNAL_ERROR' ? 500 : 409, { ok: false, error: normalized });
    }
  }
}

function brokerError(code: GianToolError['code'], message: string, retryable = false, details?: Record<string, unknown>): GianToolError {
  return { code, message, retryable, ...(details ? { details } : {}) };
}

function parseCall(value: unknown): ComputerUseBrokerCall | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['method', 'params', 'actor'].includes(key))) return null;
  if (typeof input['method'] !== 'string' || (!isComputerUseMethod(input['method']) && input['method'] !== 'computer.configure')) return null;
  const actor = input['actor'];
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return null;
  const identity = actor as Record<string, unknown>;
  if (Object.keys(identity).some(key => !['caller_id', 'session_id'].includes(key))) return null;
  if (typeof identity['caller_id'] !== 'string' || !identity['caller_id'].trim() || identity['caller_id'].length > 512) return null;
  if (typeof identity['session_id'] !== 'string' || !identity['session_id'].trim() || identity['session_id'].length > 512
    || identity['caller_id'] !== `internal-session:${identity['session_id']}`) return null;
  if (!input['params'] || typeof input['params'] !== 'object' || Array.isArray(input['params'])) return null;
  if (input['method'] === 'computer.install' || input['method'] === 'computer.install.status' || input['method'] === 'computer.uninstall') {
    if (identity['session_id'] !== 'settings-computer-use' || Object.keys(input['params']).length !== 0) return null;
  }
  if (input['method'] === 'computer.configure') {
    const params = input['params'] as ComputerUseParams;
    if (typeof params['enabled'] !== 'boolean' || Object.keys(params).some(key => !['enabled', 'restore'].includes(key))) return null;
    if ('restore' in params && params['restore'] !== true) return null;
  }
  return {
    method: input['method'],
    params: input['params'] as ComputerUseParams,
    actor: { callerId: identity['caller_id'], sessionId: identity['session_id'] },
  };
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new ComputerUseError('INVALID_ARGUMENT', 'Computer broker request is too large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed) return;
  let body = Buffer.from(JSON.stringify(value));
  if (body.byteLength > MAX_RESPONSE_BYTES) {
    body = Buffer.from(JSON.stringify({ ok: false, error: brokerError('INTERNAL_ERROR', 'Computer broker response is too large') }));
    status = 500;
  }
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('content-length', String(body.byteLength));
  response.end(body);
}

async function removeSocket(path: string): Promise<void> {
  try {
    const status = await lstat(path);
    if (!status.isSocket()) throw new Error('Computer broker path is not a socket');
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
