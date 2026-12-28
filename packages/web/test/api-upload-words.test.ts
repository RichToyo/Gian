import { afterEach, expect, it, vi } from 'vitest';
import { uploadAttachment } from '../src/api.js';

// v0.8.5: a file's card shows why it did not arrive, so it has to be words.
afterEach(() => vi.restoreAllMocks());

const refuse = (body: string, status: number) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status }));

it.each([
  [JSON.stringify({ error: { code: 'TOO_LARGE', message: 'This file is too large.' } }), 'This file is too large.'],
  [JSON.stringify({ error: 'The disk is full.' }), 'The disk is full.'],
  ['<html>proxy error</html>', 'upload failed (413)'],
  ['', 'upload failed (413)'],
])('a refused upload with the body %j says: %s', async (body, words) => {
  refuse(body, 413);
  await expect(uploadAttachment('s', new Blob(['x']), 'a.pdf')).rejects.toThrow(new Error(words));
});
