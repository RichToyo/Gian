import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve, type ServerType } from '@hono/node-server';
import { MemoryRemoteIdentity } from '../src/remote/identity.js';
import { loadConfig } from '../src/storage/config.js';
import { openDatabase } from '../src/storage/db.js';
import { createApp, type AppHandle } from '../src/web/app.js';

/**
 * End to end through the real Host app and its /ws endpoint: the Desktop
 * attention socket gets the Messages badge after auth, follows reads and
 * unreads made from two different windows, and starts from the stored
 * count after a Host restart.
 */
interface Running { handle: AppHandle; server: ServerType; port: number; origin: string; close(): Promise<void> }

/** As packaged Desktop: Main's token on every client and the Host's own origin. */
const DESKTOP_TOKEN = 'badge-test-desktop-token';

async function startHost(dataDir: string): Promise<Running> {
  const db = openDatabase(dataDir);
  const handle = createApp({ db, config: loadConfig(db), dataDir, remoteIdentity: new MemoryRemoteIdentity() });
  const server = await new Promise<ServerType>(resolve => {
    const started = serve({ fetch: handle.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(started));
  });
  handle.injectWebSocket(server);
  const port = (server.address() as AddressInfo).port;
  const config = loadConfig(db);
  return {
    handle, server, port, origin: `http://${config.host}:${config.port}`,
    close: async () => {
      await handle.shutdown().catch(() => undefined);
      await new Promise<void>(resolve => {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
      });
      db.close();
    },
  };
}

class Peer {
  readonly frames: Array<Record<string, unknown>> = [];
  private waiters: Array<() => void> = [];
  private constructor(readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      this.frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  static async open(host: Running, client?: 'attention'): Promise<Peer> {
    const socket = new WebSocket(`ws://127.0.0.1:${host.port}/ws`, {
      headers: { Origin: host.origin, 'X-Gian-Desktop-Token': DESKTOP_TOKEN },
    } as never);
    const peer = new Peer(socket);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('socket failed')), { once: true });
    });
    socket.send(JSON.stringify({ type: 'auth', token: 'dev', ...(client ? { client } : {}) }));
    await peer.until(frame => frame.type === 'auth_ok');
    return peer;
  }

  badges(): number[] {
    return this.frames.filter(frame => frame.type === 'attention:badge').map(frame => frame.count as number);
  }

  async until(match: (frame: Record<string, unknown>) => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.frames.some(match)) {
      if (Date.now() > deadline) throw new Error(`timed out; frames: ${JSON.stringify(this.frames)}`);
      await new Promise<void>(resolve => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  async badge(count: number, nth = 1): Promise<void> {
    await this.until(() => this.badges().filter(value => value === count).length >= nth);
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  close(): void {
    this.socket.close();
  }
}

test('the Host pushes the Dock badge live across windows and restores it after a restart', async t => {
  process.env['GIAN_SKIP_PROXY_WARMUP'] = '1';
  const prevToken = process.env['GIAN_DESKTOP_TOKEN'];
  process.env['GIAN_DESKTOP_TOKEN'] = DESKTOP_TOKEN;
  const prevDataDir = process.env['GIAN_DATA_DIR'];
  const dataDir = mkdtempSync(join(tmpdir(), 'gian-badge-socket-'));
  process.env['GIAN_DATA_DIR'] = dataDir;
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env['GIAN_DATA_DIR'];
    else process.env['GIAN_DATA_DIR'] = prevDataDir;
    if (prevToken === undefined) delete process.env['GIAN_DESKTOP_TOKEN'];
    else process.env['GIAN_DESKTOP_TOKEN'] = prevToken;
  });

  let host = await startHost(dataDir);
  const seed = openDatabase(dataDir);
  seed.prepare("INSERT INTO workspaces(id,name,path) VALUES('ws','Workspace','/tmp/ws')").run();
  for (const id of ['a', 'b']) {
    seed.prepare(`INSERT INTO sessions(id,name,workspace_id,executor,native_session_id,status,unread)
      VALUES(?,?,'ws','codex',?,'done',0)`).run(id, id, `native-${id}`);
  }
  seed.close();

  const dock = await Peer.open(host, 'attention');
  await dock.badge(0);
  const windowA = await Peer.open(host);
  const windowB = await Peer.open(host);
  try {
    windowA.send({ type: 'session:set_unread', session_id: 'a', unread: true });
    await dock.badge(1);
    windowB.send({ type: 'session:set_unread', session_id: 'b', unread: true });
    await dock.badge(2);
    // Read in the other window: the Dock follows whichever window read it.
    windowA.send({ type: 'session:set_unread', session_id: 'b', unread: false });
    await dock.badge(1, 2);
    windowB.send({ type: 'session:set_unread', session_id: 'a', unread: false });
    await dock.badge(0, 2);
    assert.deepEqual(dock.badges(), [0, 1, 2, 1, 0]);
    assert.ok(dock.frames.every(frame => frame.type === 'auth_ok' || frame.type === 'attention:badge'),
      'the attention socket carries no session data');
    assert.ok(!windowA.frames.some(frame => frame.type === 'attention:badge'), 'windows keep their own badge');

    windowA.send({ type: 'session:set_unread', session_id: 'a', unread: true });
    await dock.badge(1, 2);
  } finally {
    dock.close();
    windowA.close();
    windowB.close();
    await host.close();
  }

  // Restart: a fresh Host on the same data sends the stored count on auth.
  host = await startHost(dataDir);
  const reconnected = await Peer.open(host, 'attention');
  try {
    await reconnected.badge(1);
    assert.deepEqual(reconnected.badges(), [1]);
  } finally {
    reconnected.close();
    await host.close();
  }
});
