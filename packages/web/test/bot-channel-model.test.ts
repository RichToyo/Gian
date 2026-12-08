import { describe, expect, it } from 'vitest';
import { channelScene, completedChannelScene, threadScenes } from '@gian/shared/bot-channel-fixtures';
import { channelPageSchema, threadPageSchema } from '@gian/shared/bot-channel';
import {
  eligibleForNew, layoutRows, mergeRows, reactionChips, readFence, receiptEmoji, rootTitle, toggleReaction,
  type ChannelRow,
} from '../src/bots/channel/channel-model.js';

const rows = channelScene.items;

describe('bot channel layout', () => {
  it('decodes the contract fixtures it lays out', () => {
    expect(() => channelPageSchema.parse(channelScene)).not.toThrow();
    expect(() => threadPageSchema.parse(threadScenes.checkout)).not.toThrow();
  });

  it('places the New divider before the first unread row that asks for attention', () => {
    const layout = layoutRows(rows, { readThrough: channelScene.readThrough, newDivider: true });
    const index = layout.findIndex(item => item.type === 'new');
    const next = layout[index + 1];
    // The owner's own send at seq 16 is past the cursor but never unread.
    expect(next).toMatchObject({ type: 'row', row: { id: 'window-question' } });
    expect(layout.filter(item => item.type === 'new')).toHaveLength(1);
  });

  it('never raises New for owner sends, mirrors or terminal posts', () => {
    for (const row of rows) {
      if (row.kind === 'excerpt' || row.kind === 'mirror') expect(eligibleForNew(row)).toBe(false);
      if (row.kind === 'message' && row.author === 'owner') expect(eligibleForNew(row)).toBe(false);
    }
    const onlyQuiet = rows.filter(row => !eligibleForNew(row));
    expect(layoutRows(onlyQuiet, { readThrough: 0, newDivider: true }).some(item => item.type === 'new')).toBe(false);
  });

  it('separates days and starts a header on each new day', () => {
    const layout = layoutRows(rows, { readThrough: 0, newDivider: false });
    const days = layout.filter(item => item.type === 'day');
    expect(days).toHaveLength(2);
    const firstOfDay2 = layout[layout.indexOf(days[1]!) + 1];
    expect(firstOfDay2).toMatchObject({ type: 'row', continued: false });
  });

  it('stacks consecutive job cards under one header and breaks the group after them', () => {
    const layout = layoutRows(rows, { readThrough: 0, newDivider: false });
    const byId = new Map(layout.flatMap(item => (item.type === 'row' ? [[item.row.id, item]] : [])));
    expect(byId.get('checkout')).toMatchObject({ continued: false });
    expect(byId.get('electron')).toMatchObject({ continued: true });
    expect(byId.get('docs')).toMatchObject({ continued: true });
    // Posts from a thread always carry their own header.
    expect(byId.get('excerpt-electron')).toMatchObject({ continued: false });
    expect(byId.get('also-sent')).toMatchObject({ continued: false });
  });

  it('keeps a mirror and an excerpt of the same job quiet in a completed scene', () => {
    const excerpts = completedChannelScene.items.filter(row => row.kind === 'excerpt');
    expect(excerpts.map(row => row.originRootId)).toContain('checkout');
    expect(excerpts.every(row => row.countsAsUnread === false && row.attention === 'none')).toBe(true);
  });
});

describe('reactions and receipts', () => {
  const request = rows.find(row => row.id === 'request') as Extract<ChannelRow, { kind: 'message' }>;

  it('counts by emoji and marks the viewer and the bot', () => {
    expect(reactionChips(request.reactions, channelScene.viewerActorId, 'release-captain'))
      .toEqual([{ emoji: '👍', count: 2, mine: true, bot: true }]);
  });

  it('toggles only the viewer\'s own reaction', () => {
    const off = toggleReaction(request.reactions, channelScene.viewerActorId, '👍');
    expect(off).toEqual([{ emoji: '👍', actorId: 'release-captain' }]);
    expect(toggleReaction(off, channelScene.viewerActorId, '👍')).toHaveLength(2);
  });

  it('reads receipts as the bot\'s status reaction', () => {
    expect(receiptEmoji('picked_up')).toBe('👀');
    expect(receiptEmoji('done')).toBe('✅');
    expect(receiptEmoji('failed')).toBe('❗');
    expect(receiptEmoji('pending')).toBeNull();
    expect(receiptEmoji(null)).toBeNull();
  });
});

describe('paging helpers', () => {
  it('acknowledges no further than the delivered fence', () => {
    expect(readFence(rows, 33)).toBe(33);
    expect(readFence(rows, 20)).toBe(17);
  });

  it('merges by id, newest revision first, in display order', () => {
    const card = rows.find(row => row.id === 'packaging')!;
    const merged = mergeRows(rows, [{ ...card, revision: 2, title: 'Updated' } as ChannelRow]);
    expect(merged.find(row => row.id === 'packaging')).toMatchObject({ title: 'Updated' });
    const stale = mergeRows(merged, [card]);
    expect(stale.find(row => row.id === 'packaging')).toMatchObject({ title: 'Updated' });
    expect(merged.map(row => row.seq)).toEqual([...merged.map(row => row.seq)].sort((a, b) => a - b));
  });

  it('titles a thread by its job or its text', () => {
    expect(rootTitle(threadScenes.checkout!.root, 'Release captain')).toBe('Validate checkout');
    expect(rootTitle(threadScenes.request!.root, 'Release captain')).toBe('Please double-check checkout on Safari.');
  });
});
