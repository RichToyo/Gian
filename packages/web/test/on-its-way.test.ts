// What a page still sends (v0.8.8): a small window doesn't go before it is over.
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { loadEvents, sentOnTheWay, uploadAttachment } from '../src/api.js';
import { clearOutbox, outboxBusy, useImOutbox } from '../src/im-composer/outbox.js';
import type { ScopeSend } from '../src/im-composer/model.js';

afterEach(() => { vi.restoreAllMocks(); clearOutbox(); localStorage.clear(); });

it('counts what was sent to the Host until it answers, also with an error, and nothing that is only read', async () => {
  const answers: Array<{ resolve(response: Response): void; reject(error: Error): void }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
  const read = loadEvents('s').catch(() => null);
  expect(sentOnTheWay()).toBe(0);
  const one = uploadAttachment('s', new Blob(['x']), 'a.txt').catch(() => null), two = uploadAttachment('s', new Blob(['x']), 'b.txt').catch(() => null);
  expect(sentOnTheWay()).toBe(2);
  answers[1]!.resolve(new Response('{}'));
  await one;
  expect(sentOnTheWay()).toBe(1);
  answers[2]!.reject(new Error('offline'));
  await two;
  expect(sentOnTheWay()).toBe(0);
  answers[0]!.resolve(new Response('{}', { status: 500 }));
  await read;
  expect(sentOnTheWay()).toBe(0);
});

it('a message of a conversation is on its way until it is there or has failed', async () => {
  let fail!: (error: Error) => void;
  const { result } = renderHook(() => useImOutbox('dm', () => new Promise((_resolve, reject) => { fail = reject; }), true));
  expect(outboxBusy()).toBe(false);
  let sent!: Promise<unknown>;
  act(() => { sent = result.current.deliver({ clientKey: 'k', markdown: 'Hello' } as unknown as ScopeSend).catch(() => null) as Promise<unknown>; });
  expect(outboxBusy()).toBe(true);
  await act(async () => { fail(new Error('offline')); await sent; });
  expect([outboxBusy(), result.current.items.map(({ state }) => state)]).toEqual([false, ['failed']]);
});
