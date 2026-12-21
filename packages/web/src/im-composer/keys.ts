/**
 * IM keyboard helpers (v0.8.2 im.md §11) for the conversation timeline:
 * ↑ in the empty composer edits your last message; on a focused row R
 * replies in thread and E edits your own. The global IM bindings (⌥↑ / ⌥↓,
 * ⌥⇧↑ / ⌥⇧↓, ⌘⇧A) are in controllers/use-app-shortcuts.ts.
 */
import type { KeyboardEvent } from 'react';
import type { ConversationMessage } from '../conversations/shared-types.js';

const gone = (message: ConversationMessage, deleted?: ReadonlyMap<string, number>) =>
  (message.deletedAt != null && message.deletedAt > 0) || (deleted?.has(message.id) ?? false);

/** Your newest message in the timeline that is still there (↑ edits it). */
export function lastEditable(messages: readonly ConversationMessage[], deleted?: ReadonlyMap<string, number>): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.author.kind === 'owner' && !gone(message, deleted)) return message.id;
  }
  return null;
}

/** When the timeline ends with your own message: its time, so the outbox rows continue its group. */
export function ownRunEnd(messages: readonly ConversationMessage[]): number | null {
  const last = messages[messages.length - 1];
  return last && last.author.kind === 'owner' && !gone(last) ? last.createdAt : null;
}

function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
    || Boolean(target.closest('[contenteditable="true"], [role="menu"], [role="dialog"]'));
}

/**
 * R / E on a focused timeline row (the row or its hover bar has focus).
 * R opens the thread of a post (the row's Reply in thread); E opens your
 * own message's edit when the Host serves edits.
 */
export function rowKey(event: KeyboardEvent<HTMLElement>, { canEdit, onReply, onEdit }: {
  canEdit: boolean;
  onReply: (rootId: string) => void;
  onEdit: (entryId: string) => void;
}): void {
  if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || typing(event.target)) return;
  const key = event.key.toLowerCase();
  if (key !== 'r' && key !== 'e') return;
  const row = (event.target as HTMLElement).closest<HTMLElement>('article.cv-msg[data-entry-id]');
  const id = row?.dataset.entryId;
  if (!row || !id || row.dataset.deleted === 'true' || row.dataset.outbox) return;
  if (key === 'r') {
    // Only a post has Reply in thread (its root is itself).
    if (![...row.querySelectorAll('[data-testid]')].some(node => node.getAttribute('data-testid') === `act-reply-${id}`)) return;
    event.preventDefault();
    onReply(id);
    return;
  }
  if (!canEdit || row.dataset.author !== 'owner') return;
  event.preventDefault();
  onEdit(id);
}
