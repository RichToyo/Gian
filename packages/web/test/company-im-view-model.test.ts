import { describe, expect, it } from 'vitest';
import { FIXTURE_MEMBERS } from '../src/company-im/fixtures.js';
import { blocks, isUnread, mentionsIn, startsGroup, tokenize } from '../src/company-im/view/model.js';
import type { ImMessage } from '../src/company-im/types.js';

describe('company IM view model', () => {
  it('links URLs and paths (with a line) and keeps versions and plain words as text', () => {
    expect(tokenize('See packages/web/src/App.tsx:42 and https://ci.acme.example/runs/9.')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'path', path: 'packages/web/src/App.tsx', line: 42 },
      { kind: 'text', text: ' and ' },
      { kind: 'url', url: 'https://ci.acme.example/runs/9' },
      { kind: 'text', text: '.' },
    ]);
    expect(tokenize('The changelog is in CHANGELOG.md')).toContainEqual({ kind: 'path', path: 'CHANGELOG.md' });
    expect(tokenize('against release/0.8.0 today').every(t => t.kind === 'text')).toBe(true);
    expect(tokenize('v1.2.3 ships')).toEqual([{ kind: 'text', text: 'v1.2.3 ships' }]);
  });

  it('parses inline code, bold, italic, strike and mentions', () => {
    expect(tokenize('`pnpm e2e` **now** _please_ ~~later~~ @priya').map(t => t.kind)).toEqual([
      'code', 'text', 'bold', 'text', 'italic', 'text', 'strike', 'text', 'mention',
    ]);
    expect(tokenize('mail alex@acme.example')).toEqual([{ kind: 'text', text: 'mail alex@acme.example' }]);
  });

  it('splits blocks: paragraphs, lists, quotes and code fences', () => {
    expect(blocks('Hi\n\n- one\n- two\n1. a\n> quoted\n```\ncode\n```').map(b => b.kind)).toEqual(['p', 'ul', 'ol', 'quote', 'pre']);
  });

  it('turns @handles into member ids for `mentions`', () => {
    expect(mentionsIn('@priya and @devbot, not @nobody or a@b.c', FIXTURE_MEMBERS)).toEqual(['m-priya', 'b-devbot']);
  });

  it('marks a conversation unread only when someone else wrote past your cursor', () => {
    const message = { id: 'm2', sender_member_id: 'm-priya' } as ImMessage;
    const summary = (lastRead: string | null, sender = 'm-priya') => ({
      conversation: {} as never, last_message: { ...message, sender_member_id: sender },
      read_cursor: lastRead === null ? null : { last_read_message_id: lastRead } as never,
    });
    expect(isUnread(summary('m1'), 'm-alex')).toBe(true);
    expect(isUnread(summary('m2'), 'm-alex')).toBe(false);
    expect(isUnread(summary(null, 'm-alex'), 'm-alex')).toBe(false);
  });

  it('groups consecutive messages from one sender within five minutes', () => {
    const a = { sender_member_id: 'x', created_at: '2026-12-12T10:00:00Z' } as ImMessage;
    expect(startsGroup({ ...a, created_at: '2026-12-12T10:04:00Z' }, a)).toBe(false);
    expect(startsGroup({ ...a, created_at: '2026-12-12T10:06:00Z' }, a)).toBe(true);
    expect(startsGroup({ ...a, sender_member_id: 'y' }, a)).toBe(true);
  });
});
