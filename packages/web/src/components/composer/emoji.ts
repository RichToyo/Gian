/**
 * The emoji of the picker and of `:` while you type (v0.8.5). The list is a
 * file of its own that loads the first time somebody asks for an emoji, not
 * with the app. What you used last and your skin tone stay in the browser.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { onStored } from '../../other-pages.js';

export interface Emoji { char: string; name: string; group: string; /** Its light skin tone, where it has tones. */ light: string | null }

/** Words people look for that are not in Unicode's names. */
const ALSO: Readonly<Record<string, string>> = {
  'thumbs up': 'yes ok good like agree', 'thumbs down': 'no bad dislike', 'check mark button': 'yes done ok ready', 'cross mark': 'no wrong x',
  'party popper': 'tada hooray congratulations', 'face with tears of joy': 'lol laugh haha', 'rolling on the floor laughing': 'lol rofl',
  'folded hands': 'please thanks pray', 'red heart': 'love', 'person facepalming': 'oh no', 'person shrugging': 'whatever dunno', 'fire': 'hot great',
  'rocket': 'ship launch', 'eyes': 'look seen', 'hundred points': '100 perfect', 'clapping hands': 'applause bravo', 'waving hand': 'hi hello bye',
  'thinking face': 'hmm', 'smiling face with sunglasses': 'cool', 'crying face': 'sad', 'loudly crying face': 'sad sob', 'partying face': 'birthday celebrate',
  'flexed biceps': 'strong muscle', 'raising hands': 'hooray praise', 'slightly smiling face': 'smile', 'grinning face with smiling eyes': 'smile happy',
  'bug': 'error', 'warning': 'careful', 'hourglass not done': 'wait', 'light bulb': 'idea', 'pushpin': 'pin', 'bell': 'reminder', 'magnifying glass tilted left': 'search',
};

let list: readonly Emoji[] | null = null;
let loading: Promise<readonly Emoji[]> | null = null;

/** All of them, in Unicode's order; the file loads once. */
export function loadEmoji(): Promise<readonly Emoji[]> {
  loading ??= import('./emoji-list.js').then(({ EMOJI_LIST }) => {
    list = EMOJI_LIST.flatMap(([group, lines]) => lines.split('\n').map(line => {
      const space = line.indexOf(' ');
      const [char, light = null] = line.slice(0, space).split('|') as [string, string?];
      return { char, light, group, name: line.slice(space + 1) };
    }));
    return list;
  }, (error: unknown) => { loading = null; throw error; });
  return loading;
}

/** Null until the list is there. */
export function useEmoji(): readonly Emoji[] | null {
  const [emoji, setEmoji] = useState(list);
  useEffect(() => {
    if (emoji) return;
    let alive = true;
    loadEmoji().then(all => { if (alive) setEmoji(all); }, () => undefined);
    return () => { alive = false; };
  }, [emoji]);
  return emoji;
}

const plain = (text: string) => text.toLocaleLowerCase('en').replace(/[_\s:,.-]+/g, ' ').trim();

/** Those whose name has every word that was typed: names that start with it first. */
export function findEmoji(all: readonly Emoji[], query: string, most = Infinity): Emoji[] {
  const words = plain(query).split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const whole = words.join(' ');
  const found: Array<{ emoji: Emoji; rank: number }> = [];
  for (const emoji of all) {
    const name = plain(emoji.name);
    const others = ALSO[emoji.name] ?? '';
    const every = `${name} ${others}`.split(' ');
    if (!words.every(word => every.some(part => part.startsWith(word)))) continue;
    found.push({ emoji, rank: name === whole ? 0 : name.startsWith(whole) ? 1 : others.split(' ').includes(whole) ? 1.5 : ` ${name}`.includes(` ${whole}`) ? 2 : 3 });
  }
  return found.sort((a, b) => a.rank - b.rank).slice(0, most).map(({ emoji }) => emoji);
}

// ── What stays: the ones used last, and the skin tone ──────────────────────

const USED_KEY = 'gian.emoji.used.v1';
const TONE_KEY = 'gian.emoji.tone.v1';
/** Three rows of the picker. */
export const MOST_USED = 27;
/** Until you have used some. */
const STARTERS = ['👍', '✅', '👀', '🎉', '🙏', '🔥', '😄', '🚀', '❤️'];

const read = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* It lasts as long as the window. */ } };

function readUsed(): readonly string[] {
  try {
    const stored: unknown = JSON.parse(read(USED_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((char): char is string => typeof char === 'string').slice(0, MOST_USED) : [];
  } catch { return []; }
}
const readTone = (): number => { const tone = Number(read(TONE_KEY)); return Number.isInteger(tone) && tone >= 1 && tone <= 5 ? tone : 0; };

let used: readonly string[] | null = null;
let tone: number | null = null;
const listeners = new Set<() => void>();
const tell = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** The ones used last, newest first; before the first one, a few common ones. */
export const usedEmoji = (): readonly string[] => { used ??= readUsed(); return used.length ? used : STARTERS; };
export function useEmojiPrefs(): { used: readonly string[]; tone: number } {
  return { used: useSyncExternalStore(subscribe, usedEmoji), tone: useSyncExternalStore(subscribe, emojiTone) };
}
export function rememberEmoji(char: string): void {
  const before = readUsed();
  used = [char, ...before.filter(other => other !== char)].slice(0, MOST_USED);
  write(USED_KEY, JSON.stringify(used));
  tell();
}
/** 0: yellow, 1 to 5: light to dark. */
export const emojiTone = (): number => { tone ??= readTone(); return tone; };
export function setEmojiTone(next: number): void {
  tone = next;
  write(TONE_KEY, String(next));
  tell();
}
/** Another window's choices, and tests. */
export function forgetEmojiPrefs(): void { used = null; tone = null; tell(); }
onStored(key => key === USED_KEY || key === TONE_KEY, forgetEmojiPrefs);

const LIGHT = '\u{1F3FB}';
/** An emoji in a skin tone, everybody in the picture in the same. */
export const toned = (emoji: Pick<Emoji, 'char' | 'light'>, tone: number): string =>
  (tone && emoji.light ? emoji.light.replaceAll(LIGHT, String.fromCodePoint(0x1f3fa + tone)) : emoji.char);
