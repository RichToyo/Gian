/**
 * Emoji are for IM (v0.8.5): the button and the picker of its message boxes, the list after ":", and
 * the picker of a reaction. A session, a bot's page, a side chat and the page of a new session have
 * none of it, and nothing of theirs brings in this file: `:` is a character there. The picker and the
 * list of names come with the first use.
 */
import { useEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { Smile } from 'lucide-react';
import type { EmojiPicker } from '../components/composer/EmojiPicker.js';
import { emojiTone, findEmoji, loadEmoji, rememberEmoji, toned, type Emoji } from '../components/composer/emoji.js';
import type { SuggestItem, SuggestSource } from '../components/composer/suggest.js';
import type { WriteBox } from '../components/composer/write-tools.js';
import { useT } from '../i18n/index.js';
import { IconButton } from '../ui/index.js';

let Picker: typeof EmojiPicker | null = null;
export const loadEmojiPicker = (): Promise<void> => import('../components/composer/EmojiPicker.js').then(file => { Picker = file.EmojiPicker; });

/** The picker, as soon as it is there. Where it can't be had it closes again, and the next click asks anew. */
export function EmojiPanel(props: ComponentProps<typeof EmojiPicker>) {
  const [, setThere] = useState(false);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  useEffect(() => {
    if (Picker) return;
    let here = true;
    loadEmojiPicker().then(() => { if (here) setThere(true); }, () => { if (here) close.current(false); });
    return () => { here = false; };
  }, []);
  return Picker && <Picker {...props} />;
}

export function EmojiButton({ box, testId, disabled = false }: { box: RefObject<WriteBox | null>; testId: string; disabled?: boolean }) {
  const t = useT();
  const button = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  return (
    <>
      <IconButton ref={button} size="composer" icon={<Smile />} label={t('imComposer.emoji')} data-testid={`${testId}-emoji`} aria-haspopup="dialog" aria-expanded={picking} disabled={disabled}
                  onClick={() => setPicking(open => !open)} />
      {picking && !disabled && (
        <EmojiPanel anchor={button} label={t('imComposer.emoji')} testId={`${testId}-emoji-picker`} onClose={byKey => { setPicking(false); if (byKey) box.current?.focus(); }}
                    onPick={(char, more) => { box.current?.insertText(char); if (!more) { setPicking(false); box.current?.focus(); } }} />
      )}
    </>
  );
}

interface EmojiItem extends SuggestItem { emoji: Emoji }
const MOST_EMOJI = 40;

/** `:` and two letters, at the start of a word: `foo:bar` and times stay as they are. */
export function useEmojiSource(): SuggestSource | null {
  const t = useT();
  // Filled by the first `:`; asking for the list here would load it with the app.
  const known = useRef<readonly Emoji[] | null>(null);
  return useMemo<SuggestSource<EmojiItem> | null>(() => {
    const rows = (all: readonly Emoji[], query: string): EmojiItem[] => findEmoji(all, query, MOST_EMOJI).map(emoji => ({
      key: emoji.char, title: emoji.name, picture: <span className="suggest-emoji">{toned(emoji, emojiTone())}</span>, group: t('composer.suggest.emoji'), emoji,
    }));
    return {
      id: 'emoji',
      label: t('composer.suggest.emoji'),
      match: before => {
        const found = /(?:^|\s):([a-z][a-z0-9_+-]+)$/i.exec(before);
        return found && { query: found[1]!, length: found[1]!.length + 1 };
      },
      items: query => (known.current ? rows(known.current, query) : loadEmoji().then(all => { known.current = all; return rows(all, query); })),
      pick: ({ emoji }) => { rememberEmoji(emoji.char); return toned(emoji, emojiTone()); },
    };
  }, [t]) as SuggestSource | null;
}
