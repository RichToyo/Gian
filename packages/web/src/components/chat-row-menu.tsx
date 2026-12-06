import { createContext, useContext, type MouseEvent } from 'react';
import {
  AlarmClock,
  AlarmClockOff,
  Archive,
  Bookmark,
  BookmarkX,
  CircleCheck,
  Columns2,
  ExternalLink,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
} from 'lucide-react';
import type { Session } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { useContextMenu, type ContextMenuEntry } from './ContextMenu.js';
import { canMarkUnread, canToggleLater } from '../workbench/tab-status.js';
import { clockTime, formatRemindAt, remindPresets, type RemindPreset } from '../presentation/messages-inbox.js';

/** What a conversation row can ask the workbench for (App provides it). */
export interface ChatRowActions {
  /** Open the conversation: a preview tab, a kept tab, or in the other pane. */
  open: (sessionId: string, options: { preview: boolean; split?: boolean }) => void;
  /** Which side "Open in split" lands on, for the menu label. */
  splitSide: () => 'left' | 'right';
  rename: (sessionId: string) => void;
  markUnread: (sessionId: string) => void;
  /** Later (Messages): set a Done conversation aside, with an optional
   *  reminder (ISO-8601), or take it out. */
  setLater?: (sessionId: string, input: { later: boolean; remindAt?: string | null; since?: string | null }) => void;
  /** "Pick a time…": ask for a reminder time, then set it. */
  pickRemindTime?: (sessionId: string) => void;
}

const PRESET_LABEL: Record<RemindPreset, string> = {
  hour: 'messages.remind.hour',
  evening: 'messages.remind.evening',
  tomorrow: 'messages.remind.tomorrow',
};

/** "Later" and "Remind me ›" for a Done conversation; in Later, "Remind me
 *  ›" (with "Don't remind me") and "Remove from Later". */
export function laterMenuEntries(
  session: Session,
  actions: Pick<ChatRowActions, 'setLater' | 'pickRemindTime'> | null,
  t: (key: string) => string,
  now: Date = new Date(),
): ContextMenuEntry[] {
  const setLater = actions?.setLater;
  if (!setLater || !canToggleLater(session)) return [];
  const inLater = !!session.later_at;
  const since = session.later_at ?? null;
  const remind = (remindAt: string | null) => setLater(session.id, { later: true, remindAt, since });
  const submenu: ContextMenuEntry[] = remindPresets(now).map(preset => ({
    id: `remind-${preset.id}`,
    label: t(PRESET_LABEL[preset.id]),
    // "Tomorrow" says the day already: its hint is the time alone.
    hint: preset.id === 'tomorrow' ? clockTime(preset.at) : formatRemindAt(preset.at.toISOString(), now, t),
    onSelect: () => remind(preset.at.toISOString()),
  }));
  if (actions?.pickRemindTime) {
    const pick = actions.pickRemindTime;
    submenu.push(
      { kind: 'separator', id: 'remind-sep' },
      { id: 'remind-pick', label: t('messages.remind.pick'), onSelect: () => pick(session.id) },
    );
  }
  if (inLater && session.later_remind_at) {
    submenu.push(
      { kind: 'separator', id: 'remind-sep-off' },
      { id: 'remind-off', label: t('messages.remind.off'), icon: AlarmClockOff, onSelect: () => remind(null) },
    );
  }
  const entries: ContextMenuEntry[] = [];
  if (!inLater) {
    entries.push({ id: 'later-add', label: t('messages.later.add'), icon: Bookmark, onSelect: () => remind(null) });
  }
  entries.push({ id: 'later-remind', label: t('messages.remind.title'), icon: AlarmClock, onSelect: () => undefined, submenu });
  if (inLater) {
    entries.push({ id: 'later-remove', label: t('messages.later.remove'), icon: BookmarkX, onSelect: () => setLater(session.id, { later: false }) });
  }
  return entries;
}

export const ChatRowActionsContext = createContext<ChatRowActions | null>(null);

export interface ChatRowMenuBase {
  pinned?: boolean;
  onPin?: (pinned: boolean) => void;
  onArchive?: () => void;
  /** Subtasks: mark done / reopen. */
  complete?: { done: boolean; disabled?: boolean; onToggle: () => void };
}

/** The right-click menu of a conversation row (Messages, Tasks). */
export function chatRowMenuEntries(
  session: Session,
  base: ChatRowMenuBase,
  actions: ChatRowActions | null,
  t: (key: string) => string,
): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = [];
  if (actions) {
    entries.push(
      { id: 'open', label: t('rowMenu.open'), onSelect: () => actions.open(session.id, { preview: true }) },
      { id: 'keep-open', label: t('rowMenu.keepOpen'), icon: ExternalLink, onSelect: () => actions.open(session.id, { preview: false }) },
      {
        id: 'open-split',
        label: t(actions.splitSide() === 'left' ? 'rowMenu.openLeft' : 'rowMenu.openRight'),
        icon: Columns2,
        shortcut: '⌘\\',
        onSelect: () => actions.open(session.id, { preview: false, split: true }),
      },
      { kind: 'separator', id: 'sep-open' },
    );
  }
  if (base.onPin) {
    entries.push(base.pinned
      ? { id: 'unpin', label: t('coding.session.unpin'), icon: PinOff, onSelect: () => base.onPin!(false) }
      : { id: 'pin', label: t('coding.session.pin'), icon: Pin, onSelect: () => base.onPin!(true) });
  }
  if (base.complete) {
    entries.push(base.complete.done
      ? { id: 'reopen', label: t('tasks.subtask.reopen'), icon: RotateCcw, disabled: base.complete.disabled, onSelect: base.complete.onToggle }
      : { id: 'complete', label: t('tasks.subtask.complete'), icon: CircleCheck, disabled: base.complete.disabled, onSelect: base.complete.onToggle });
  }
  if (actions) {
    if (canMarkUnread(session)) {
      entries.push({ id: 'mark-unread', label: t('rowMenu.markUnread'), icon: MailOpen, onSelect: () => actions.markUnread(session.id) });
    }
    if (session.completed_at == null) {
      entries.push({ id: 'rename', label: t('rowMenu.rename'), icon: Pencil, onSelect: () => actions.rename(session.id) });
    }
    const later = laterMenuEntries(session, actions, t);
    if (later.length > 0) entries.push({ kind: 'separator', id: 'sep-later' }, ...later);
  }
  if (base.onArchive) {
    entries.push(
      { kind: 'separator', id: 'sep-archive' },
      { id: 'archive', label: t('coding.session.archive'), icon: Archive, onSelect: base.onArchive },
    );
  }
  return entries;
}

/** Row handlers: right-click opens the menu, double-click keeps the tab. */
export function useChatRowMenu(session: Session, base: ChatRowMenuBase): {
  onContextMenu: (event: MouseEvent) => void;
  onDoubleClick: () => void;
} {
  const t = useT();
  const actions = useContext(ChatRowActionsContext);
  const openMenu = useContextMenu();
  return {
    onContextMenu: event => openMenu(event, () => chatRowMenuEntries(session, base, actions, t)),
    onDoubleClick: () => actions?.open(session.id, { preview: false }),
  };
}
