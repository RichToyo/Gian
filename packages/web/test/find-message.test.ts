/** Where a message is that was noted without its conversation (v0.8.8). The answers are a real Host's: a reply is no message `around` finds. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findMessage } from '../src/conversations/find-message.js';

const bot = (id: string) => ({ kind: 'bot', id });
const directory = [
  { channelId: 'g-other', kind: 'group', epoch: 'e1', members: [bot('b2')] },
  { channelId: 'g-team', kind: 'group', epoch: 'e2', members: [bot('b1'), bot('b2')] },
  { channelId: 'dm-b1', kind: 'dm', epoch: 'e3', members: [bot('b1')] },
];
/** Message → its conversation, and whether it is a reply. */
const messages: Record<string, { at: string; reply?: boolean }> = { 'm-dm': { at: 'dm-b1' }, 'm-team': { at: 'g-team' }, 'm-reply': { at: 'g-team', reply: true }, 'm-other': { at: 'g-other' } };
let asked: string[];
let down: string[];
let loaded: boolean;
let tell: () => void;
const store = {
  subscribe: (on: () => void) => { tell = on; return () => undefined; }, loadDirectory: async () => null,
  getSnapshot: () => ({ directoryLoaded: loaded, directory: loaded ? directory : [] }),
  historyReadPage: async (channelId: string, { around }: { around?: string }) => {
    if (messages[around!]?.at !== channelId || messages[around!]?.reply) throw new Error('Request failed (404)');
    return { channelId, items: [{ id: around }] };
  },
} as unknown as Parameters<typeof findMessage>[0];

beforeEach(() => {
  asked = [];
  down = [];
  loaded = true;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const [, channel, message] = /conversations\/([^/]+)\/messages\/([^/]+)\/reactions$/.exec(path)!;
    asked.push(channel!);
    if (down.includes(channel!)) return Response.json({ error: 'x' }, { status: 503 });
    return messages[message!]?.at === channel ? Response.json({ reactions: [] }) : Response.json({ error: 'not found' }, { status: 404 });
  }));
});

describe('findMessage', () => {
  it('finds one in the bot’s DM without asking elsewhere', async () => {
    expect(await findMessage(store, 'b1', 'm-dm')).toEqual({ channelId: 'dm-b1', epoch: 'e3', reply: false });
    expect(asked).toEqual(['dm-b1']);
  });
  it('finds one in a channel the bot is in, and says when it is a reply', async () => {
    expect(await findMessage(store, 'b1', 'm-team')).toEqual({ channelId: 'g-team', epoch: 'e2', reply: false });
    expect(await findMessage(store, 'b1', 'm-reply')).toEqual({ channelId: 'g-team', epoch: 'e2', reply: true });
  });
  it('finds none where the bot isn’t, nor one that is gone', async () => {
    expect(await findMessage(store, 'b1', 'm-other')).toBeNull();
    expect(await findMessage(store, 'b1', 'm-gone')).toBeNull();
    expect(asked).not.toContain('g-other');
  });
  it('waits until the app knows the conversations', async () => {
    loaded = false;
    const found = findMessage(store, 'b1', 'm-dm');
    loaded = true;
    tell();
    expect(await found).toMatchObject({ channelId: 'dm-b1' });
  });
  it('doesn’t say "gone" when a conversation couldn’t be asked', async () => {
    down = ['dm-b1'];
    expect(await findMessage(store, 'b1', 'm-team')).toMatchObject({ channelId: 'g-team' });
    await expect(findMessage(store, 'b1', 'm-gone')).rejects.toThrow('(503)');
  });
});
