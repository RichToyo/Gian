/**
 * A message's reactions in the conversation views: the chips under it
 * (emoji and count; the owner's own highlighted and toggled by a click, a
 * bot's read-only; who reacted on hover), a trailing "+", and the "Add
 * reaction" action in the row's hover actions, both opening the emoji
 * picker of the composers (v0.8.5): every emoji where the Host takes any, and
 * the thirteen it always took otherwise. Nothing here moves the row on hover: the actions and tips are
 * positioned over it.
 */
import { useRef, type RefObject } from 'react';
import { SmilePlus } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { EmojiPanel } from '../im-composer/emoji.js';
import { PICKER_EMOJI, reactionChipViews, reactionKey, useConversationReactions } from './reactions.js';
import { takesAnyEmoji, useHostFeatures } from '../utils/host-features.js';
import { named, tip, IconButton } from '../ui/index.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export type PickerFrom = 'actions' | 'chips' | null;

function ReactionPicker({ entryId, onClose, returnTo }: { entryId: string; onClose: () => void; returnTo: RefObject<HTMLButtonElement | null> }) {
  const t = useT();
  const reactions = useConversationReactions();
  const any = takesAnyEmoji(useHostFeatures());
  if (!reactions) return null;
  const mine = new Set((reactions.of(entryId)?.reactions ?? []).filter(reaction => reaction.actorId === reactions.viewerId).map(reaction => reactionKey(reaction.emoji)));
  const close = (byKey: boolean) => { onClose(); if (byKey) returnTo.current?.focus(); };
  return (
    <EmojiPanel anchor={returnTo} label={t('channel.react.pick')} {...(any ? { first: { title: t('channel.react.quick'), emoji: PICKER_EMOJI } } : { only: PICKER_EMOJI })}
                isChosen={emoji => mine.has(reactionKey(emoji))} testId={`reaction-picker-${entryId}`} onClose={close}
                onPick={(emoji, more) => { reactions.toggle(entryId, emoji); if (!more) close(true); }} />
  );
}

/** The row's hover action: Add reaction (and its picker). */
export function ReactionAction({ entryId, picker, setPicker, bare = false }: { entryId: string; picker: PickerFrom; setPicker: (from: PickerFrom) => void;
  /** Inside another action bar: the button and its picker, without their own bar. */
  bare?: boolean }) {
  const t = useT();
  const reactions = useConversationReactions();
  const button = useRef<HTMLButtonElement>(null);
  if (!reactions?.of(entryId)?.reactable) return null;
  const open = picker === 'actions';
  const content = (
    <>
      <IconButton ref={button} size="tool" icon={<SmilePlus />} label={t('channel.react.add')} aria-expanded={open}
                  aria-haspopup="dialog" data-testid={`react-${entryId}`} onClick={() => setPicker(open ? null : 'actions')} />
      {open && <ReactionPicker entryId={entryId} returnTo={button} onClose={() => setPicker(null)} />}
    </>
  );
  return bare ? content : <div className="ui-toolbar cv-acts" data-open={open ? 'true' : undefined}>{content}</div>;
}

/** The chips under a message, with a trailing "+". */
export function ReactionChips({ entryId, picker, setPicker }: { entryId: string; picker: PickerFrom; setPicker: (from: PickerFrom) => void }) {
  const t = useT();
  const reactions = useConversationReactions();
  const add = useRef<HTMLButtonElement>(null);
  const entry = reactions?.of(entryId) ?? null;
  if (!reactions || !entry || entry.reactions.length === 0) return null;
  const chips = reactionChipViews(entry.reactions, reactions.viewerId, reactions.nameOf);
  const open = picker === 'chips';
  return (
    <div className="cv-rx" data-testid={`reactions-${entryId}`}>
      {chips.map(chip => {
        const who = fill(t('conversations.react.who'), { names: chip.names.join(', '), emoji: chip.emoji });
        const body = (
          <>
            <span className="e" aria-hidden>{chip.emoji}</span>
            <span aria-hidden>{chip.count}</span>
          </>
        );
        // Only the owner's own reaction toggles; a bot's is read-only.
        return chip.mine && entry.reactable ? (
          <button key={chip.emoji} type="button" className="cv-rc" data-mine="true" aria-pressed="true" {...tip(who)}
                  aria-label={`${chip.emoji} ${chip.count}. ${who}. ${t('conversations.react.remove')}`}
                  data-testid={`chip-${entryId}-${chip.emoji}`} onClick={() => reactions.toggle(entryId, chip.emoji)}>
            {body}
          </button>
        ) : (
          <span key={chip.emoji} className="cv-rc" data-mine={chip.mine ? 'true' : undefined} role="img" {...tip(who)}
                aria-label={`${chip.emoji} ${chip.count}. ${who}`} tabIndex={0} data-testid={`chip-${entryId}-${chip.emoji}`}>
            {body}
          </span>
        );
      })}
      {entry.reactable && (
        <span className="cv-rx-add-wrap">
          <button ref={add} type="button" className="cv-rx-add" {...named(t('channel.react.add'))}
                  aria-expanded={open} aria-haspopup="dialog" data-testid={`reactions-add-${entryId}`}
                  onClick={() => setPicker(open ? null : 'chips')}>+</button>
          {open && <ReactionPicker entryId={entryId} returnTo={add} onClose={() => setPicker(null)} />}
        </span>
      )}
    </div>
  );
}
