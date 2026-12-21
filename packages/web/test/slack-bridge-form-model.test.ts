/**
 * Settings › Slack Bridge save bar model (v0.8.2 WS-3d, slack-bridge.md §8):
 * only changed fields are sent, `channelMap` is the full non-DM map and
 * never has a direct message, and a read never overwrites an edit.
 */
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';
import { seedStatus } from '../harness/acceptance/slack-bridge-seed.js';
import {
  changesSummary,
  channelMapFor,
  draftChanges,
  draftFrom,
  draftProblems,
  hasProblems,
  reactionFrom,
  reactionValue,
  rebaseDraft,
  savePatch,
} from '../src/settings/slack-bridge/form-model.js';

const t = (key: string) => (EN as Record<string, string>)[key] ?? key;

describe('reactions', () => {
  it.each([
    ['eyes', { on: true, code: 'eyes' }],
    [':eyes:', { on: true, code: 'eyes' }],
    ['off', { on: false, code: 'eyes' }],
    ['none', { on: false, code: 'eyes' }],
    ['', { on: true, code: 'eyes' }],
  ])('%s', (value, draft) => {
    expect(reactionFrom(value, 'eyes')).toEqual(draft);
  });

  it('saves "off" for a switched-off reaction and the default for an empty field', () => {
    expect(reactionValue({ on: false, code: 'eyes' }, 'eyes')).toBe('off');
    expect(reactionValue({ on: true, code: '' }, 'eyes')).toBe('eyes');
    expect(reactionValue({ on: true, code: ':hourglass_flowing_sand:' }, 'eyes')).toBe('hourglass_flowing_sand');
  });
});

describe('save patch', () => {
  const status = seedStatus('connected');

  it('sends nothing for an untouched draft', () => {
    const draft = draftFrom(status);
    expect(draftChanges(status, draft).any).toBe(false);
    expect(savePatch(status, draft)).toEqual({});
  });

  it('sends only the changed fields', () => {
    const draft = { ...draftFrom(status), thinking: { on: true, code: ':hourglass_flowing_sand:' }, done: { on: false, code: 'white_check_mark' } };
    expect(savePatch(status, draft)).toEqual({ thinkingEmoji: 'hourglass_flowing_sand', doneEmoji: 'off' });
    expect(changesSummary(t, draftChanges(status, draft))).toBe('2 reactions');
  });

  it('sends the full non-DM channel map when a channel is added, never a DM', () => {
    const draft = { ...draftFrom(status), added: [{ gianConvId: 'ch-standup', name: 'standup', slackChannelId: 'C0EXAMPLE03' }] };
    const patch = savePatch(status, draft);
    expect(patch).toEqual({ channelMap: { 'ch-design-review': 'C0EXAMPLE01', 'ch-release-notes': 'C0EXAMPLE02', 'ch-standup': 'C0EXAMPLE03' } });
    const dmIds = status.localChannelMappings.filter(mapping => mapping.kind === 'dm').map(mapping => mapping.gianConvId);
    expect(dmIds.length).toBeGreaterThan(0);
    for (const id of dmIds) expect(patch.channelMap).not.toHaveProperty(id);
    expect(changesSummary(t, draftChanges(status, draft))).toBe('1 channel');
  });

  it('drops a DM even if one is added or saved without a kind', () => {
    const odd = { ...status, localChannelMappings: [...status.localChannelMappings, { gianConvId: 'dm-research', slackChannelId: 'D0EXAMPLE02' }] };
    const map = channelMapFor(odd, { edited: {}, added: [{ gianConvId: 'dm-gian-ops', slackChannelId: 'C0EXAMPLE09' }] });
    expect(Object.keys(map).sort()).toEqual(['ch-design-review', 'ch-release-notes']);
  });

  it('sends an edited Slack channel ID in the map', () => {
    const draft = { ...draftFrom(status), edited: { 'ch-release-notes': ' C0EXAMPLE09 ' } };
    expect(savePatch(status, draft).channelMap).toEqual({ 'ch-design-review': 'C0EXAMPLE01', 'ch-release-notes': 'C0EXAMPLE09' });
  });

  it('trims the member ID, clears it with "", and names the changes in order', () => {
    const draft = { ...draftFrom(status), owner: ' W0EXAMPLE02 ', auto: true };
    expect(savePatch(status, draft)).toEqual({ ownerSlackUserId: 'W0EXAMPLE02', autoChannels: true });
    expect(changesSummary(t, draftChanges(status, draft))).toBe('member ID, automatic channels');
    expect(savePatch(status, { ...draftFrom(status), owner: '' })).toEqual({ ownerSlackUserId: '' });
  });

  it('blocks Save on a bad member ID, shortcode or channel ID', () => {
    const draft = { ...draftFrom(status), owner: 'X123', thinking: { on: true, code: 'not valid!' }, edited: { 'ch-design-review': 'D0EXAMPLE01' } };
    const problems = draftProblems(t, draft);
    expect(problems.owner).toBe('Member IDs start with U or W.');
    expect(problems.thinking).toBe('Use a Slack emoji shortcode, such as :eyes:.');
    expect(problems.channels['ch-design-review']).toBe('Slack channel IDs start with C or G.');
    expect(hasProblems(problems)).toBe(true);
    expect(hasProblems(draftProblems(t, draftFrom(status)))).toBe(false);
  });
});

describe('a read never overwrites an edit', () => {
  it('keeps edited fields and follows untouched ones', () => {
    const before = seedStatus('connected');
    const draft = { ...draftFrom(before), owner: 'U0EXAMPLE02' };
    const after = { ...before, ownerSlackUserId: 'U0EXAMPLE03', thinkingEmoji: 'hourglass', autoChannels: true };
    const next = rebaseDraft(before, after, draft);
    expect(next.owner).toBe('U0EXAMPLE02');
    expect(next.thinking).toEqual({ on: true, code: 'hourglass' });
    expect(next.auto).toBe(true);
  });

  it('drops an added row once the Host maps it', () => {
    const before = seedStatus('connected');
    const draft = { ...draftFrom(before), added: [{ gianConvId: 'ch-standup', slackChannelId: 'C0EXAMPLE03' }] };
    const after = { ...before, localChannelMappings: [...before.localChannelMappings, { gianConvId: 'ch-standup', slackChannelId: 'C0EXAMPLE03', kind: 'channel' }] };
    expect(rebaseDraft(before, after, draft).added).toEqual([]);
  });
});
