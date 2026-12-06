// Several live conversations per connection: `events:subscribe_set` adds a
// set of followed conversations beside the `events:subscribe` one.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import type { WSContext } from 'hono/ws';
import { EVENT_SUBSCRIPTION_SET_MAX, type ServerToClientMessage } from '@gian/shared';
import type { SessionManager } from '../src/session/manager.js';

delete process.env.GIAN_AUTH_REQUIRED;
delete process.env.GIAN_DESKTOP_TOKEN;
const { makeWsHandlers } = await import('../src/web/ws-handler.js');
const { WsBroadcaster } = await import('../src/web/ws-broadcast.js');

type Frame = Record<string, unknown> & { type: string };
const client = (sent: Frame[]) =>
  ({ send: (value: string) => { sent.push(JSON.parse(value) as Frame); }, close: () => {} }) as unknown as WSContext;
const event = (sessionId: string, callId: string) =>
  ({ type: 'event', session_id: sessionId, turn: 1, call_id: callId, event: 'x', ts: 1, data: {} }) as ServerToClientMessage;

test('a connection follows its subscribed conversation plus a set, in order per conversation', () => {
  const broadcaster = new WsBroadcaster();
  const sent: Frame[] = [];
  const legacySent: Frame[] = [];
  const ws = client(sent);
  broadcaster.add(ws);
  broadcaster.add(client(legacySent));
  broadcaster.subscribeToEvents(ws, 'main');
  const first = broadcaster.subscribeToEventSet(ws, 'replace', ['pane-a', 'pane-b', 'pane-a']);
  assert.deepEqual(first, { session_ids: ['pane-a', 'pane-b'], primary: 'main', added: ['pane-a', 'pane-b'], removed: [], dropped: [] });
  for (const [session, call] of [['main', '1'], ['pane-a', '2'], ['other', '3'], ['pane-b', '4'], ['pane-a', '5']] as const)
    broadcaster.broadcast(event(session, call));
  assert.deepEqual(sent.map(f => [f.session_id, f.call_id]), [['main', '1'], ['pane-a', '2'], ['pane-b', '4'], ['pane-a', '5']]);
  assert.equal(legacySent.length, 5, 'a client that never subscribed still gets everything');
  sent.length = 0;
  assert.deepEqual(broadcaster.subscribeToEventSet(ws, 'remove', ['pane-a']).removed, ['pane-a']);
  assert.deepEqual(broadcaster.subscribeToEventSet(ws, 'add', ['pane-c']).session_ids, ['pane-b', 'pane-c']);
  broadcaster.subscribeToEvents(ws, null);
  for (const session of ['main', 'pane-a', 'pane-b', 'pane-c']) broadcaster.broadcast(event(session, session));
  assert.deepEqual(sent.map(f => f.session_id), ['pane-b', 'pane-c'], 'the set is independent of the single subscription');
  broadcaster.broadcast({ type: 'session:updated', session: { id: 'x' } } as ServerToClientMessage);
  assert.equal(sent.at(-1)!.type, 'session:updated', 'other messages are unaffected');
});

test('the set is capped, and a set alone opts the connection into filtering', () => {
  const broadcaster = new WsBroadcaster();
  const sent: Frame[] = [];
  const ws = client(sent);
  broadcaster.add(ws);
  const ids = Array.from({ length: EVENT_SUBSCRIPTION_SET_MAX + 3 }, (_, i) => 's' + i);
  const result = broadcaster.subscribeToEventSet(ws, 'replace', ids);
  assert.equal(result.session_ids.length, EVENT_SUBSCRIPTION_SET_MAX);
  assert.deepEqual(result.dropped, ids.slice(EVENT_SUBSCRIPTION_SET_MAX));
  assert.equal(result.primary, null);
  broadcaster.broadcast(event('unrelated', 'u'));
  broadcaster.broadcast(event('s0', 'a'));
  assert.deepEqual(sent.map(f => f.session_id), ['s0']);
  assert.deepEqual(broadcaster.subscribeToEventSet(ws, 'add', ['extra']).dropped, ['extra']);
  broadcaster.remove(ws);
  broadcaster.add(ws);
  assert.deepEqual(broadcaster.subscribeToEventSet(ws, 'add', []).session_ids, [], 'the set belongs to the connection');
});

test('events:subscribe_set is answered with events:subscribed and validated', async () => {
  const broadcaster = new WsBroadcaster();
  const activated: string[] = [];
  const handlers = makeWsHandlers({
    sessions: { async activateSession(id: string) { activated.push(id); } } as unknown as SessionManager,
    broadcaster,
  });
  const sent: Frame[] = [];
  const ws = client(sent);
  handlers.onOpen(new Event('open'), ws);
  await handlers.onMessage({ data: JSON.stringify({ type: 'auth', token: 't' }) }, ws);
  sent.length = 0;
  const send = (msg: Record<string, unknown>) => handlers.onMessage({ data: JSON.stringify(msg) }, ws);
  await send({ type: 'events:subscribe', session_id: 'main' });
  await send({ type: 'events:subscribe_set', op: 'replace', session_ids: ['pane-a'], request_id: 'r-1' });
  assert.deepEqual(sent, [{ type: 'events:subscribed', session_ids: ['pane-a'], primary: 'main', added: ['pane-a'], removed: [], dropped: [] }],
    'no operation:result; the answer frame comes first');
  assert.deepEqual(activated, ['main'], 'following does not attach Agents');
  broadcaster.broadcast(event('pane-a', 'live'));
  assert.equal(sent.at(-1)!.call_id, 'live');
  sent.length = 0;
  await send({ type: 'events:subscribe_set', op: 'toggle', session_ids: ['x'] });
  assert.equal(sent[0]!.type, 'error');
});
