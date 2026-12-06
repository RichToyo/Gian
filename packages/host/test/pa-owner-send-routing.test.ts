// The Host enforces IM delivery for a bot's conversation: an owner message
// sent through the ordinary conversation paths joins the bot's queue.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import type { WSContext } from 'hono/ws';
import type { SessionManager } from '../src/session/manager.js';

delete process.env.GIAN_AUTH_REQUIRED;
delete process.env.GIAN_DESKTOP_TOKEN;

const { makeWsHandlers } = await import('../src/web/ws-handler.js');
const { WsBroadcaster } = await import('../src/web/ws-broadcast.js');

test('composer sends, steers and queue additions for a bot conversation go to the bot', async () => {
  const direct: string[] = [];
  const routed: Array<{ sessionId: string; text: string; items?: readonly unknown[] }> = [];
  const sessions = {
    async sendMessage(sessionId: string) { direct.push('send:' + sessionId); },
    async steerMessage(sessionId: string) { direct.push('steer:' + sessionId); },
    enqueueMessage(sessionId: string) { direct.push('queue:' + sessionId); },
    async activateSession() {},
  } as unknown as SessionManager;
  const handlers = makeWsHandlers({
    sessions,
    broadcaster: new WsBroadcaster(),
    routeOwnerSend: (sessionId, input) => {
      if (sessionId !== 'bot-conversation') return false;
      routed.push({ sessionId, ...input });
      return true;
    },
  });
  const sent: Array<Record<string, unknown>> = [];
  const ws = { send: (value: string) => { sent.push(JSON.parse(value)); }, close: () => {} } as unknown as WSContext;
  handlers.onOpen(new Event('open'), ws);
  await handlers.onMessage({ data: JSON.stringify({ type: 'auth', token: 'test-token' }) }, ws);
  const send = (msg: Record<string, unknown>) => handlers.onMessage({ data: JSON.stringify(msg) }, ws);
  await send({ type: 'message:send', session_id: 'bot-conversation', text: 'Ship it', items: [{ type: 'text', text: 'note' }] });
  await send({ type: 'message:steer', session_id: 'bot-conversation', text: 'Also docs' });
  await send({ type: 'queue:add', session_id: 'bot-conversation', text: 'Later' });
  await send({ type: 'message:send', session_id: 'ordinary', text: 'Hello' });
  assert.deepEqual(routed.map((r) => r.text), ['Ship it', 'Also docs', 'Later']);
  assert.deepEqual(routed[0]!.items, [{ type: 'text', text: 'note' }]);
  assert.deepEqual(direct, ['send:ordinary'], 'ordinary conversations are untouched');
  assert.ok(!sent.some((frame) => frame.type === 'error'), JSON.stringify(sent));
});
