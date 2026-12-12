/**
 * A message's reactions in the conversation views: the chips under it
 * (emoji and count; the owner's own highlighted and toggled by a click, a
 * bot's read-only; who reacted on hover), a trailing "+", and the "Add
 * reaction" action in the row's hover actions, both opening the fixed
 * picker. Nothing here moves the row on hover: the actions and tips are
 * positioned over it.
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { SmilePlus } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { PICKER_EMOJI, reactionChipViews, useConversationReactions, type ReactionEmoji } from './reactions.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export type PickerFrom = 'actions' | 'chips' | null;

function ReactionPicker({ entryId, onClose, returnTo }: { entryId: string; onClose: () => void; returnTo: RefObject<HTMLButtonElement | null> }) {
  const t = useT();
  const reactions = useConversationReactions();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onDown = (event: PointerEvent) => {
      if (ref.current?.contains(event.target as Node) || returnTo.current?.contains(event.target as Node)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [onClose, returnTo]);
  if (!reactions) return null;
  const mine = new Set((reactions.of(entryId)?.reactions ?? []).filter(reaction => reaction.actorId === reactions.viewerId).map(reaction => reaction.emoji));
  const close = () => { onClose(); returnTo.current?.focus(); };
  return (
    <div ref={ref} className="cv-picker" role="dialog" aria-label={t('channel.react.pick')} data-testid={`reaction-picker-${entryId}`}
         onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }}>
      {PICKER_EMOJI.map(emoji => (
        <button key={emoji} type="button" aria-label={fill(t('channel.react.with'), { emoji })} aria-pressed={mine.has(emoji)}
                data-testid={`pick-${entryId}-${emoji}`}
                onClick={() => { reactions.toggle(entryId, emoji); close(); }}>{emoji}</button>
      ))}
    </div>
  );
}

/** The row's hover actions: optional leading actions (e.g. manual Translate) plus Add reaction (and its picker). */
export function ReactionAction({ entryId, picker, setPicker, leading = null, keepOpen = false }: {
  entryId: string;
  picker: PickerFrom;
  setPicker: (from: PickerFrom) => void;
  leading?: ReactNode;
  keepOpen?: boolean;
}) {
  const t = useT();
  const reactions = useConversationReactions();
  const button = useRef<HTMLButtonElement>(null);
  const reactable = Boolean(reactions?.of(entryId)?.reactable);
  if (!reactable && !leading) return null;
  const open = picker === 'actions';
  return (
    <div className="cv-acts" data-open={open || keepOpen ? 'true' : undefined}>
      {leading}
      {reactable && (
        <>
          <button ref={button} type="button" aria-label={t('channel.react.add')} title={t('channel.react.add')} aria-expanded={open}
                  aria-haspopup="dialog" data-testid={`react-${entryId}`} onClick={() => setPicker(open ? null : 'actions')}>
            <SmilePlus aria-hidden />
          </button>
          {open && <ReactionPicker entryId={entryId} returnTo={button} onClose={() => setPicker(null)} />}
        </>
      )}
    </div>
  );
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
            <span className="cv-tip" aria-hidden>{who}</span>
          </>
        );
        // Only the owner's own reaction toggles; a bot's is read-only.
        return chip.mine && entry.reactable ? (
          <button key={chip.emoji} type="button" className="cv-rc" data-mine="true" aria-pressed="true"
                  aria-label={`${chip.emoji} ${chip.count}. ${who}. ${t('conversations.react.remove')}`}
                  data-testid={`chip-${entryId}-${chip.emoji}`} onClick={() => reactions.toggle(entryId, chip.emoji as ReactionEmoji)}>
            {body}
          </button>
        ) : (
          <span key={chip.emoji} className="cv-rc" data-mine={chip.mine ? 'true' : undefined} role="img"
                aria-label={`${chip.emoji} ${chip.count}. ${who}`} tabIndex={0} data-testid={`chip-${entryId}-${chip.emoji}`}>
            {body}
          </span>
        );
      })}
      {entry.reactable && (
        <span className="cv-rx-add-wrap">
          <button ref={add} type="button" className="cv-rx-add" aria-label={t('channel.react.add')} title={t('channel.react.add')}
                  aria-expanded={open} aria-haspopup="dialog" data-testid={`reactions-add-${entryId}`}
                  onClick={() => setPicker(open ? null : 'chips')}>+</button>
          {open && <ReactionPicker entryId={entryId} returnTo={add} onClose={() => setPicker(null)} />}
        </span>
      )}
    </div>
  );
}
