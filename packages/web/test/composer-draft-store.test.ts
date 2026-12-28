/** Long pastes of a session's draft lie beside it (v0.8.5): a letter writes the words, never the pastes again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageContextItem } from '@gian/shared';
import { forgetDraft, readStoredDraft, storeDraft } from '../src/components/composer/draft-store.js';

const KEY = 'gian.composer.draft.v4.s1';
const LINE = 'A line of a long log.\n';
const paste = (id: string, lines = 1000): MessageContextItem => ({ type: 'pastedText', id, text: LINE.repeat(lines), lineCount: lines, byteSize: LINE.length * lines });
const chip = (id: string) => ({ type: 'reference' as const, id, referenceType: 'context' as const, label: id });
const draft = (text: string, ...contextItems: MessageContextItem[]) => ({
  text, document: { version: 1, segments: [{ type: 'text' as const, text }, ...contextItems.map(item => chip(item.id))] }, attachments: [], contextItems,
});
const places = () => Object.keys(localStorage).filter(key => key.startsWith('gian.composer.paste.')).sort();

beforeEach(() => localStorage.clear());
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

describe('a stored draft', () => {
  it('comes back word for word with its pastes, long and short', () => {
    const whole = draft('see ', paste('long'), paste('short', 9), { type: 'folder', id: 'f', path: '/a/b', name: 'b' });
    storeDraft(KEY, whole);
    expect(places()).toEqual([`gian.composer.paste.v1.${KEY}.long`]);
    expect(readStoredDraft(KEY)).toEqual(whole);
  });

  it('writes a long paste once, however many letters follow', () => {
    const items = [paste('a'), paste('b')];
    storeDraft(KEY, draft('', ...items));
    const set = vi.spyOn(Storage.prototype, 'setItem');
    for (const text of ['h', 'he', 'hello']) storeDraft(KEY, draft(text, ...items));
    expect(set.mock.calls.map(([key]) => key)).toEqual([KEY, KEY, KEY]);
    expect(Math.max(...set.mock.calls.map(([, value]) => value.length))).toBeLessThan(1000);
    expect(readStoredDraft(KEY)).toEqual(draft('hello', ...items));
  });

  it('clears a paste that left the draft, and has it again after undo', () => {
    storeDraft(KEY, draft('x', paste('a'), paste('b')));
    storeDraft(KEY, draft('x', paste('b')));
    expect(places()).toEqual([`gian.composer.paste.v1.${KEY}.b`]);
    storeDraft(KEY, draft('x', paste('a'), paste('b')));
    expect(readStoredDraft(KEY)).toEqual(draft('x', paste('a'), paste('b')));
  });

  it('leaves the same paste in another draft alone', () => {
    const other = 'gian.new-session.draft.v2.workspace.w1';
    storeDraft(other, draft('x', paste('a')));
    storeDraft(KEY, draft('x', paste('a')));
    forgetDraft(other);
    expect(readStoredDraft(other)).toBeNull();
    expect(readStoredDraft(KEY)).toEqual(draft('x', paste('a')));
    forgetDraft(KEY);
    expect(localStorage).toHaveLength(0);
  });

  it('keeps the words when the storage has no room for a paste', () => {
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (value.length > 5000) throw new DOMException('full', 'QuotaExceededError');
      set.call(this, key, value);
    });
    storeDraft(KEY, draft('words stay', paste('a')));
    expect(readStoredDraft(KEY)).toEqual(draft('words stay', paste('a')));
    expect(localStorage.getItem(KEY)).toContain('words stay');
  });

  it('gives the words without a chip for a paste that is gone', () => {
    storeDraft(KEY, draft('words stay', paste('a'), paste('b')));
    localStorage.removeItem(`gian.composer.paste.v1.${KEY}.a`);
    expect(readStoredDraft(KEY)).toEqual(draft('words stay', paste('b')));
  });

  it('reads a draft from before', () => {
    const whole = draft('older', paste('a'));
    localStorage.setItem(KEY, JSON.stringify(whole));
    expect(readStoredDraft(KEY)).toEqual(whole);
  });
});
