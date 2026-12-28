// v0.8.5: the emoji picker of the composers and of reactions, and its data:
// a list of our own made from Unicode's emoji-test.txt (scripts/emoji-list.mjs).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmojiPicker } from '../src/components/composer/EmojiPicker.js';
import { findEmoji, forgetEmojiPrefs, loadEmoji, MOST_USED, rememberEmoji, toned, usedEmoji, type Emoji } from '../src/components/composer/emoji.js';
import { LocaleProvider } from '../src/i18n/index.js';

let all: readonly Emoji[] = [];
beforeAll(async () => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  all = await loadEmoji();
});
beforeEach(() => { localStorage.clear(); forgetEmojiPrefs(); });
const names = (found: readonly Emoji[]) => found.map(emoji => emoji.name);

function open(props: Partial<React.ComponentProps<typeof EmojiPicker>> = {}) {
  const onPick = vi.fn();
  const onClose = vi.fn();
  function Here() {
    const anchor = useRef<HTMLButtonElement>(null);
    return <><button ref={anchor} type="button">open</button><EmojiPicker anchor={anchor} label="Emoji" onPick={onPick} onClose={onClose} {...props} /></>;
  }
  render(<LocaleProvider locale="en"><Here /></LocaleProvider>);
  return { onPick, onClose, user: userEvent.setup(), field: screen.getByRole('combobox'), picker: screen.getByRole('dialog', { name: 'Emoji' }) };
}
const now = () => { const id = screen.getByRole('combobox').getAttribute('aria-activedescendant'); return id ? document.getElementById(id)!.getAttribute('aria-label') : null; };

describe('the list', () => {
  it('has every group of Unicode once, each emoji once, and skin tones by themselves', () => {
    expect([...new Set(all.map(emoji => emoji.group))]).toEqual(['Smileys & Emotion', 'People & Body', 'Animals & Nature', 'Food & Drink', 'Travel & Places', 'Activities', 'Objects', 'Symbols', 'Flags']);
    expect(new Set(all.map(emoji => emoji.char)).size).toBe(all.length);
    expect(all.length).toBeGreaterThan(1800);
    expect(all.filter(emoji => /[\u{1F3FB}-\u{1F3FF}]/u.test(emoji.char))).toEqual([]);
  });

  it('is found by name, by the start of its words, and by what people call it', () => {
    expect(names(findEmoji(all, 'party popper'))).toEqual(['party popper']);
    expect(names(findEmoji(all, 'tada'))).toEqual(['party popper']);
    expect(names(findEmoji(all, 'thumbs_up'))[0]).toBe('thumbs up');
    expect(names(findEmoji(all, 'heart'))[0]).toMatch(/^heart/);
    expect(findEmoji(all, 'no such emoji')).toEqual([]);
    expect(findEmoji(all, '  ')).toEqual([]);
  });

  it('takes a skin tone where it has them, everybody in the picture the same', () => {
    const [wave, shake, rocket] = ['waving hand', 'handshake', 'rocket'].map(name => all.find(emoji => emoji.name === name)!);
    expect(toned(wave!, 0)).toBe(wave!.char);
    expect(toned(wave!, 3)).toBe(`${wave!.char}\u{1F3FD}`);
    expect(toned(shake!, 5).match(/\p{Emoji_Modifier}/gu)?.every(one => one === '\u{1F3FF}')).toBe(true);
    expect(toned(rocket!, 3)).toBe(rocket!.char);
  });
});

describe('the picker', () => {
  it('starts in the search; letters find, Enter takes the first, Shift+Enter takes it and stays', async () => {
    const { user, field, onPick } = open();
    expect(field).toHaveFocus();
    // Nothing chosen, nothing taken.
    await user.keyboard('{Enter}');
    expect(onPick).not.toHaveBeenCalled();
    await user.type(field, 'party pop');
    expect(now()).toBe('party popper');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(onPick).toHaveBeenLastCalledWith('🎉', true);
    await user.keyboard('{Enter}');
    expect(onPick).toHaveBeenLastCalledWith('🎉', false);
    await user.clear(field);
    await user.type(field, 'zzzz');
    expect(screen.getByRole('status')).toHaveTextContent('No emoji has that name');
  });

  it('the arrows walk over rows of nine, from one group into the next, in the same column', async () => {
    const { user } = open();
    const [used, first] = screen.getAllByRole('group');
    const labels = (group: HTMLElement) => within(group).getAllByRole('option').map(option => option.getAttribute('aria-label'));
    expect(labels(used!)).toHaveLength(9);
    await user.keyboard('{ArrowDown}');
    expect(now()).toBe(labels(used!)[0]);
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(now()).toBe(labels(used!)[2]);
    await user.keyboard('{ArrowDown}');
    expect(now()).toBe(labels(first!)[2]);
    await user.keyboard('{ArrowDown}');
    expect(now()).toBe(labels(first!)[11]);
    await user.keyboard('{ArrowUp}{ArrowUp}{ArrowLeft}');
    expect(now()).toBe(labels(used!)[1]);
  });

  it('keeps what was used last first, each once, three rows of it', async () => {
    const { user, field } = open();
    await user.type(field, 'rocket');
    await user.keyboard('{Enter}');
    expect(usedEmoji()).toEqual(['🚀']);
    act(() => { for (const emoji of all.slice(0, 30)) rememberEmoji(emoji.char); rememberEmoji(all[10]!.char); });
    expect(usedEmoji()).toHaveLength(MOST_USED);
    expect(usedEmoji().slice(0, 2)).toEqual([all[10]!.char, all[29]!.char]);
    // Also in the next window.
    forgetEmojiPrefs();
    expect(usedEmoji()[0]).toBe(all[10]!.char);
  });

  it('keeps your skin tone', async () => {
    const { user, field, onPick } = open();
    await user.click(screen.getByTestId('emoji-tone'));
    await user.click(screen.getByRole('radio', { name: 'Medium-dark' }));
    expect(field).toHaveFocus();
    await user.type(field, 'waving hand');
    await user.keyboard('{Enter}');
    expect(onPick).toHaveBeenLastCalledWith('👋🏾', false);
    forgetEmojiPrefs();
    expect(localStorage.getItem('gian.emoji.tone.v1')).toBe('4');
  });

  it('a click takes one; Escape and a press elsewhere close it, the first one back to the text', async () => {
    const { user, onPick, onClose, picker } = open();
    await user.click(within(picker).getAllByRole('option', { name: 'grinning face' })[0]!);
    expect(onPick).toHaveBeenCalledWith('😀', false);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenLastCalledWith(true);
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenLastCalledWith(false);
  });

  it('a short list shows just those, in their order, without tones, and does not count as used', async () => {
    const { user, onPick } = open({ only: ['👍', '🙏', '❓'], isChosen: char => char === '🙏' });
    expect(screen.getAllByRole('option').map(option => [option.textContent, option.getAttribute('aria-selected')])).toEqual([['👍', 'false'], ['🙏', 'true'], ['❓', 'false']]);
    expect(screen.queryByTestId('emoji-tone')).toBeNull();
    await user.keyboard('{ArrowRight}{Enter}');
    expect(onPick).toHaveBeenCalledWith('🙏', false);
    expect(localStorage.getItem('gian.emoji.used.v1')).toBeNull();
  });
});

it('the file with the names is not part of what the app loads at its start', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name));
  const statics = files.filter(name => /^import (?!type)[^;]*emoji-list\.js/m.test(readFileSync(`src/${name}`, 'utf8')));
  expect(statics).toEqual([]);
  await waitFor(() => expect(readFileSync('src/components/composer/emoji.ts', 'utf8')).toContain("import('./emoji-list.js')"));
});
