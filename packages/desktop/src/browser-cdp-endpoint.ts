import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';
import type { WebContents } from 'electron';
import { inputNotReceived, isHiddenPage, sendBrowserInput, takesKey } from './browser-input.js';
import { scrollBackgroundPage, withBackgroundViewport } from './browser-surface.js';
import type { BrowserController } from './browser-controller.js';

const MOVE_LIMIT_MS = 50;

interface ManagedConnection {
  contents: WebContents;
  sockets: Set<Socket>;
  onMessage: (event: Electron.Event, method: string, params: unknown, sessionId?: string) => void;
  onDetach: () => void;
}

export class BrowserCdpEndpoint {
  private server: Server | null = null;
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly token = randomBytes(24).toString('base64url');

  constructor(private readonly controller: BrowserController) {}

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((_request, response) => {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('Not found');
    });
    server.on('upgrade', (request, socket, head) => {
      void this.upgrade(request.url ?? '', request.headers.origin, request.headers['sec-websocket-key'], socket as Socket, head);
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      this.server = null;
      server.close();
      throw error;
    }
  }

  websocketForTab(tabId: string): string {
    const address = this.server?.address() as AddressInfo | null;
    if (!address || address.address !== '127.0.0.1') throw new Error('Browser CDP endpoint is not listening');
    return `ws://127.0.0.1:${address.port}/devtools/page/${this.token}/${encodeURIComponent(tabId)}`;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets()) socket.destroy();
    for (const [tabId, connection] of this.connections) this.detach(tabId, connection);
    this.connections.clear();
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }

  private *sockets(): Iterable<Socket> {
    for (const connection of this.connections.values()) yield* connection.sockets;
  }

  private async upgrade(rawUrl: string, origin: string | undefined, requestKey: string | undefined, socket: Socket, head: Buffer): Promise<void> {
    const prefix = `/devtools/page/${this.token}/`;
    if (origin || !rawUrl.startsWith(prefix)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    let tabId: string;
    try {
      tabId = decodeURIComponent(rawUrl.slice(prefix.length));
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!requestKey) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    let connection = this.connections.get(tabId);
    try {
      if (!connection) {
        // A page without a document answers no command that needs its renderer,
        // and the client's first question is one.
        const { contents } = this.controller.automationPage(tabId);
        if (!contents.getURL()) {
          await contents.loadURL('about:blank');
          // Back must not lead there.
          contents.once('did-navigate', () => { contents.navigationHistory.removeEntryAtIndex(0); });
        }
        connection = this.connections.get(tabId) ?? this.attach(tabId);
      }
      const accept = createHash('sha1').update(`${requestKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      connection.sockets.add(socket);
      const state = { buffer: head, fragments: [] as Buffer[], opcode: 0 };
      socket.on('data', chunk => {
        state.buffer = Buffer.concat([state.buffer, chunk]);
        try {
          this.consume(tabId, connection!, socket, state);
        } catch {
          socket.destroy();
        }
      });
      socket.on('close', () => {
        connection!.sockets.delete(socket);
        if (connection!.sockets.size === 0) this.detach(tabId, connection!);
      });
      socket.on('error', () => socket.destroy());
    } catch {
      socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
    }
  }

  private attach(tabId: string): ManagedConnection {
    const { contents } = this.controller.automationPage(tabId);
    if (contents.debugger.isAttached()) throw new Error('Browser page already has a debugger');
    contents.debugger.attach('1.3');
    const connection: ManagedConnection = {
      contents,
      sockets: new Set(),
      onMessage: (_event, method, params, sessionId) => {
        // The client attached to this page and drops events of any other session.
        const message = JSON.stringify({ method, params, sessionId: sessionId || `gian-${tabId}` });
        for (const socket of connection.sockets) writeFrame(socket, message);
      },
      onDetach: () => {
        for (const socket of connection.sockets) socket.destroy();
        this.connections.delete(tabId);
      },
    };
    contents.debugger.on('message', connection.onMessage);
    contents.debugger.once('detach', connection.onDetach);
    this.connections.set(tabId, connection);
    return connection;
  }

  private detach(tabId: string, connection: ManagedConnection): void {
    if (this.connections.get(tabId) !== connection) return;
    this.connections.delete(tabId);
    connection.contents.debugger.off('message', connection.onMessage);
    connection.contents.debugger.off('detach', connection.onDetach);
    if (!connection.contents.isDestroyed() && connection.contents.debugger.isAttached()) {
      try {
        connection.contents.debugger.detach();
      } catch {
        // The renderer may have exited with its last CDP client.
      }
    }
  }

  private consume(
    tabId: string,
    connection: ManagedConnection,
    socket: Socket,
    state: { buffer: Buffer; fragments: Buffer[]; opcode: number },
  ): void {
    while (true) {
      const frame = readFrame(state.buffer);
      if (!frame) return;
      state.buffer = state.buffer.subarray(frame.consumed);
      if (frame.opcode === 0x8) {
        socket.end();
        return;
      }
      if (frame.opcode === 0x9) {
        writeFrame(socket, frame.payload.toString('utf8'), 0xA);
        continue;
      }
      if (frame.opcode === 0xA) continue;
      if (frame.opcode !== 0) {
        state.fragments = [frame.payload];
        state.opcode = frame.opcode;
      } else {
        state.fragments.push(frame.payload);
      }
      if (!frame.fin) continue;
      const payload = Buffer.concat(state.fragments).toString('utf8');
      state.fragments = [];
      if (state.opcode !== 0x1) continue;
      void this.command(tabId, connection, socket, payload);
    }
  }

  private async command(tabId: string, connection: ManagedConnection, socket: Socket, payload: string): Promise<void> {
    let message: { id?: unknown; method?: unknown; params?: unknown; sessionId?: unknown };
    try {
      message = JSON.parse(payload) as typeof message;
    } catch {
      socket.destroy();
      return;
    }
    if (!Number.isInteger(message.id) || typeof message.method !== 'string' || this.connections.get(tabId) !== connection) return;
    try {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const session = typeof message.sessionId === 'string' && message.sessionId !== `gian-${tabId}` ? message.sessionId : undefined;
      const result = this.targetCommand(tabId, message.method)
        ?? await this.sendCommand(tabId, connection, message.method, params, session);
      writeFrame(socket, JSON.stringify({ id: message.id, result: result ?? {} }));
    } catch (error) {
      writeFrame(socket, JSON.stringify({
        id: message.id,
        error: { code: -32_000, message: error instanceof Error ? error.message : String(error) },
      }));
    }
  }

  private async sendCommand(
    tabId: string, connection: ManagedConnection, method: string, params: Record<string, unknown>, session?: string,
  ): Promise<unknown> {
    const debuggerApi = connection.contents.debugger;
    const wheel = method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel';
    if (!session && (wheel || method === 'Page.captureScreenshot')) {
      const { backgroundViewport } = this.controller.automationPage(tabId);
      if (backgroundViewport) {
        // A client may disconnect during capture. Never clear overrides on a
        // replacement debugger session.
        const cdp = {
          sendCommand: async (name: string, args?: Record<string, unknown>) => {
            if (this.connections.get(tabId) !== connection) throw new Error('Browser client disconnected');
            return debuggerApi.sendCommand(name, args);
          },
        };
        return withBackgroundViewport(cdp, backgroundViewport, async () => {
          if (!wheel) return cdp.sendCommand(method, params);
          await scrollBackgroundPage(cdp, Number(params.deltaX ?? 0), Number(params.deltaY ?? 0));
          return {};
        });
      }
    }
    const send = () => debuggerApi.sendCommand(method, params, session);
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
      // A page on screen answers with its next frame. A hidden one takes
      // seconds, and the client sends the press only after this answer.
      return Promise.race([send(), new Promise(resolve => setTimeout(() => resolve({}), MOVE_LIMIT_MS))]);
    }
    if (wheel && !session && await isHiddenPage(debuggerApi)) {
      await scrollBackgroundPage(debuggerApi, Number(params.deltaX ?? 0), Number(params.deltaY ?? 0));
      return {};
    }
    const event = method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' ? 'pointerdown'
      : method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown') && takesKey(params.modifiers) ? 'keydown'
        : null;
    if (!event) return send();
    if (await sendBrowserInput(connection.contents, event, send)) return {};
    // The client sends no release after an error, and a button must not stay pressed.
    if (event === 'pointerdown') void debuggerApi.sendCommand(method, { ...params, type: 'mouseReleased' }, session).catch(() => {});
    throw new Error(inputNotReceived(event));
  }

  private targetCommand(tabId: string, method: string): Record<string, unknown> | null {
    const state = this.controller.getState(tabId);
    const targetInfo = {
      targetId: tabId,
      type: 'page',
      title: state.title,
      url: state.url,
      attached: true,
      canAccessOpener: false,
    };
    if (method === 'Target.getTargets') return { targetInfos: [targetInfo] };
    if (method === 'Target.getTargetInfo') return { targetInfo };
    if (method === 'Target.createTarget') return { targetId: tabId };
    if (method === 'Target.attachToTarget') return { sessionId: `gian-${tabId}` };
    // The client sees the one page it was given, not Gian's own windows.
    if (method === 'Target.activateTarget' || method === 'Target.detachFromTarget' || method === 'Target.setDiscoverTargets') return {};
    return null;
  }
}

function readFrame(buffer: Buffer): { opcode: number; fin: boolean; payload: Buffer; consumed: number } | null {
  if (buffer.length < 2) return null;
  const fin = (buffer[0]! & 0x80) !== 0;
  const opcode = buffer[0]! & 0x0f;
  const masked = (buffer[1]! & 0x80) !== 0;
  let length = buffer[1]! & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const extended = buffer.readBigUInt64BE(2);
    if (extended > 6n * 1024n * 1024n) throw new Error('CDP frame is too large');
    length = Number(extended);
    offset = 10;
  }
  if (!masked || length > 6 * 1024 * 1024) throw new Error('Invalid CDP WebSocket frame');
  if (buffer.length < offset + 4 + length) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
  for (let index = 0; index < payload.length; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
  return { opcode, fin, payload, consumed: offset + 4 + length };
}

function writeFrame(socket: Socket, value: string, opcode = 0x1): void {
  if (socket.destroyed) return;
  const payload = Buffer.from(value);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}
