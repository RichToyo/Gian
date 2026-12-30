import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxItemPublic } from '@gian/shared';
import { createOperationDispatcher, type OperationDispatcher } from '../src/operations/dispatcher.js';
import '../src/operations/inbox.js';
import { mockFetch } from './setup.js';

/** What the Host answers: the item with its read mark. */
const read: InboxItemPublic = {
  id: 'update/item', source_kind: 'session.question', status: 'pending', generation: 7, revision: 2, unread: false,
  read_at: '2026-10-12T01:00:00.000Z', title: 'Deploy to production?', summary: 'The agent asked a question.',
  target: { type: 'session', session_id: 's-1', turn: 2, interaction_id: 'int-1' }, display: { kind: 'session.question', interaction_id: 'int-1' },
  actions: ['open', 'answer', 'cancel'], created_at: '2026-10-12T01:00:00.000Z', updated_at: '2026-10-12T01:00:00.000Z', closed_at: null,
};
const occurrence = { id: read.id, generation: read.generation };

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

describe('marking a notified item as read', () => {
  let dispatcher: OperationDispatcher;
  beforeEach(() => { dispatcher = createOperationDispatcher(); });
  afterEach(() => {
    dispatcher.dispose();
    vi.useRealTimers();
  });
  const outcome = (id: string) => dispatcher.store.getRun(id);

  it('sends exactly the notified occurrence through a pending run', async () => {
    const response = deferredResponse();
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    mockFetch(async (input, init) => {
      calls.push({ url: String(input), init });
      return response.promise;
    });
    const run = dispatcher.dispatch('inbox.markRead', occurrence);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/inbox/update%2Fitem/read');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ generation: 7 });
    expect(outcome(run.id)?.phase).toBe('pending');
    response.resolve(Response.json(read));
    await vi.waitFor(() => expect(outcome(run.id)?.phase).toBe('confirmed'));
    expect(outcome(run.id)?.result).toEqual(read);
  });

  it('a second click while the first is under way sends nothing more; another occurrence does', () => {
    const post = vi.fn(async () => deferredResponse().promise);
    mockFetch(post);
    const first = dispatcher.dispatch('inbox.markRead', occurrence);
    expect(dispatcher.dispatch('inbox.markRead', occurrence).id).toBe(first.id);
    expect(post).toHaveBeenCalledTimes(1);
    dispatcher.dispatch('inbox.markRead', { ...occurrence, generation: 8 });
    expect(post).toHaveBeenCalledTimes(2);
    expect(dispatcher.store.getPendingRuns()).toHaveLength(2);
  });

  it('an item that moved on meanwhile keeps the code `stale` and is not tried again', async () => {
    const calls: string[] = [];
    mockFetch(async (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return Response.json({ error: 'stale', message: 'Occurrence changed.' }, { status: 409 });
    });
    const run = dispatcher.dispatch('inbox.markRead', occurrence);
    await vi.waitFor(() => expect(outcome(run.id)?.phase).toBe('failed'));
    expect(outcome(run.id)?.errorCode).toBe('stale');
    expect(calls).toEqual(['POST /api/inbox/update%2Fitem/read']);
  });

  it('no answer in time leaves the outcome unknown; a late answer changes nothing and nothing is sent again', async () => {
    dispatcher.dispose();
    vi.useFakeTimers();
    // The dispatcher captures timer functions at construction.
    dispatcher = createOperationDispatcher();
    const response = deferredResponse();
    const post = vi.fn(async () => response.promise);
    mockFetch(post);
    const run = dispatcher.dispatch('inbox.markRead', occurrence);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(outcome(run.id)?.phase).toBe('timed-out');
    response.resolve(Response.json(read));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome(run.id)?.phase).toBe('timed-out');
    expect(outcome(run.id)?.result).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(1);
  });
});
