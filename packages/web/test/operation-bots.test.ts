/**
 * Bot writes run as registered `pending` operations (operations/bots.ts):
 * the bots client still hands its callers the Host's answer, a double submit
 * of the same write joins the run in flight, a Host refusal keeps its words,
 * and the app's dispatcher shows the runs once wired.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerBotAsk, createBotConnector, rotateBotConnector, saveBotMemoryFile, updateBotInstructions } from '../src/bots/bots-client.js';
import { cancelPaJob } from '../src/assistants/pa-client.js';
import { createOperationDispatcher } from '../src/operations/dispatcher.js';
import { registry } from '../src/operations/registry.js';
import { wireBotOperations } from '../src/operations/bots.js';
import '../src/operations/facts.js';
import { OPERATION_POLICIES } from '../src/operations/types.js';
import { answeredAsk } from './go-host.js';
import { mockFetch } from './setup.js';

describe('bot operations', () => {
  let unwire: (() => void) | null = null;
  afterEach(() => { unwire?.(); unwire = null; });

  it('registers every bot write as a pending operation', () => {
    const names = Object.keys(OPERATION_POLICIES).filter(name => name.startsWith('bot.'));
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      expect(registry.has(name as never)).toBe(true);
      expect(registry.get(name as never).policy).toBe('pending');
    }
  });

  it('answers once for a double click and hands both callers the Host answer', async () => {
    const posts: string[] = [];
    mockFetch(async (input, init) => {
      posts.push(`${init?.method} ${String(input)} ${String(init?.body)}`);
      await new Promise(resolve => setTimeout(resolve, 5));
      return Response.json(answeredAsk({ id: 'ask-1', botId: 'lead', question: 'Ship it?', options: ['Yes', 'No'] }, 'Yes'));
    });
    const [first, second] = await Promise.all([
      answerBotAsk('lead', 'ask-1', 'Yes'),
      answerBotAsk('lead', 'ask-1', 'Yes'),
    ]);
    expect(posts).toEqual(['POST /api/pa/bots/lead/asks/ask-1/answer {"answer":"Yes"}']);
    // In the app's words: the Host sends times as text and leaves out what is empty.
    expect(first).toEqual({
      id: 'ask-1', botId: 'lead', jobId: null, sessionId: null, interactionId: null, question: 'Ship it?', options: ['Yes', 'No'],
      status: 'answered', answer: 'Yes', createdAt: Date.parse('2026-12-26T20:01:00.000Z'), answeredAt: Date.parse('2026-12-26T20:05:00.000Z'),
    });
    expect(second).toEqual(first);
  });

  it('reads the answer of the older Host, too, which has a name around it', async () => {
    mockFetch(async () => Response.json({ ask: answeredAsk({ id: 'ask-1', botId: 'lead', question: 'Ship it?' }, 'Yes') }));
    expect(await answerBotAsk('lead', 'ask-1', 'Yes')).toMatchObject({ id: 'ask-1', status: 'answered', answer: 'Yes' });
  });

  it('runs two different saves of one file on their own', async () => {
    const bodies: unknown[] = [];
    mockFetch(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, path: 'MEMORY.md' });
    });
    await Promise.all([
      saveBotMemoryFile('lead', 'MEMORY.md', 'one'),
      saveBotMemoryFile('lead', 'MEMORY.md', 'two'),
    ]);
    expect(bodies).toEqual([{ path: 'MEMORY.md', content: 'one' }, { path: 'MEMORY.md', content: 'two' }]);
  });

  it('keeps the Host words when it refuses', async () => {
    mockFetch(async () => new Response('{"error":"Instructions are too long"}', { status: 400 }));
    await expect(updateBotInstructions('lead', 'x')).rejects.toThrow('Instructions are too long');
    mockFetch(async () => new Response('', { status: 502 }));
    await expect(cancelPaJob('job-1')).rejects.toThrow('Request failed (502)');
  });

  it('hands a connector’s token to the one who asked, and keeps none among the runs', async () => {
    const dispatcher = createOperationDispatcher();
    const settled = vi.spyOn(dispatcher.store, 'applyResult');
    unwire = wireBotOperations(dispatcher, vi.fn());
    const token = 'pa1_token-that-opens-nothing';
    mockFetch(async () => Response.json({ binding: { id: 'b1', name: 'Builds' }, token }));
    expect((await createBotConnector('ada', { name: 'Builds', wake: true })).token).toBe(token);
    expect((await rotateBotConnector('ada', 'b1')).token).toBe(token);
    const runs = settled.mock.calls.map(([id]) => dispatcher.store.getRun(id)!);
    expect(runs.map(run => run.name)).toEqual(['bot.createConnector', 'bot.rotateConnector']);
    for (const run of runs) {
      expect(JSON.stringify(run)).not.toContain(token);
      expect((run.result as { token: { take: () => string | null } }).token.take()).toBeNull();
    }
  });

  it('runs on the app dispatcher once wired', async () => {
    const dispatcher = createOperationDispatcher();
    unwire = wireBotOperations(dispatcher, vi.fn());
    let release: () => void = () => {};
    mockFetch(() => new Promise(resolve => {
      release = () => resolve(Response.json({ stopErrors: ['w-1 did not stop'] }));
    }));
    const stopping = cancelPaJob('job-1');
    // In flight on the app's dispatcher, where the app shows its busy state.
    await vi.waitFor(() => expect(dispatcher.store.getPendingRuns('bot-job:job-1').map(run => run.name)).toEqual(['bot.cancelJob']));
    release();
    await expect(stopping).resolves.toEqual({ stopErrors: ['w-1 did not stop'] });
    expect(dispatcher.store.getPendingRuns('bot-job:job-1')).toEqual([]);
  });
});
