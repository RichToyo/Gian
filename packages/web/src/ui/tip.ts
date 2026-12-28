import type { KeyId } from '../shortcut-prefs.js';

/**
 * What a control says when the pointer rests on it (v0.8.5). These are only
 * attributes; one TooltipHost for the whole window shows them (Tooltip.tsx).
 * Never a `title`: macOS shows that late, in its own look, and not at all for
 * the keyboard.
 */
export interface TipProps {
  'aria-label'?: string;
  'aria-description'?: string;
  'data-tip'?: string;
  'data-tip-key'?: KeyId;
  'data-tip-cut'?: string;
}

/** An icon button: its name, for the screen reader and in the tooltip, with the
 *  shortcut the keymap has for it now. */
export const named = (label: string, key?: KeyId): TipProps =>
  ({ 'aria-label': label, 'data-tip': label, ...(key && { 'data-tip-key': key }) });

/** More than the control's text says: a path, a date, why it is greyed. */
export const tip = (text: string | null | undefined, key?: KeyId): TipProps =>
  (text ? { 'aria-description': text, 'data-tip': text, ...(key && { 'data-tip-key': key }) } : {});

/** The text itself, shown only when it is cut off. `text` when the control
 *  shows less than all of it even then. */
export const tipIfCut = (text?: string): TipProps => ({ 'data-tip-cut': text ?? '' });
