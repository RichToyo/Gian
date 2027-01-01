import { createContext, useContext } from 'react';
import {
  Archive,
  Columns2,
  GitFork,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
} from 'lucide-react';
import type { Session } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { useRowMenu, type MenuEntry } from '../ui/index.js';
import { newTabEntry } from '../workbench/new-tab-entry.js';
import { canMarkUnread } from '../workbench/tab-status.js';
import { ONE_PANE } from '../workbench/this-window.js';

/** What a conversation row can ask the workbench for (App provides it). */
export interface ChatRowActions {
  /** Open the conversation here, or in the other pane. */
  open: (sessionId: string, options: { split?: boolean }) => void;
  /** Which side "Open in split" lands on, for the menu label. */
  splitSide: () => 'left' | 'right';
  rename: (sessionId: string) => void;
  fork?: (sessionId: string) => { disabled?: boolean; title?: string; onFork: () => void } | null;
  markUnread: (sessionId: string) => void;
}

export const ChatRowActionsContext = createContext<ChatRowActions | null>(null);

export interface ChatRowMenuBase {
  pinned?: boolean;
  onPin?: (pinned: boolean) => void;
  onArchive?: () => void;
}

/** The right-click menu of a conversation row (Messages). */
export function chatRowMenuEntries(
  session: Session,
  base: ChatRowMenuBase,
  actions: ChatRowActions | null,
  t: (key: string) => string,
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (actions) {
    entries.push(
      { id: 'open', label: t('rowMenu.open'), onSelect: () => actions.open(session.id, {}) },
      newTabEntry(t, () => actions.open(session.id, {})),
      ...(ONE_PANE ? [] : [{
        id: 'open-split',
        label: t(actions.splitSide() === 'left' ? 'rowMenu.openLeft' : 'rowMenu.openRight'),
        icon: Columns2,
        shortcut: 'tab.split' as const,
        onSelect: () => actions.open(session.id, { split: true }),
      }]),
      { kind: 'separator', id: 'sep-open' },
    );
  }
  if (base.onPin) {
    entries.push(base.pinned
      ? { id: 'unpin', label: t('coding.session.unpin'), icon: PinOff, onSelect: () => base.onPin!(false) }
      : { id: 'pin', label: t('coding.session.pin'), icon: Pin, onSelect: () => base.onPin!(true) });
  }
  if (actions) {
    if (canMarkUnread(session)) {
      entries.push({ id: 'mark-unread', label: t('rowMenu.markUnread'), icon: MailOpen, onSelect: () => actions.markUnread(session.id) });
    }
    if (session.completed_at == null) {
      entries.push({ id: 'rename', label: t('rowMenu.rename'), icon: Pencil, onSelect: () => actions.rename(session.id) });
      const forkInfo = actions.fork?.(session.id);
      if (forkInfo) {
        entries.push({
          id: 'fork',
          label: t('fork.title'),
          icon: GitFork,
          disabled: forkInfo.disabled,
          ...(forkInfo.title ? { tip: forkInfo.title } : {}),
          onSelect: forkInfo.onFork,
        });
      }
    }
  }
  if (base.onArchive) {
    entries.push(
      { kind: 'separator', id: 'sep-archive' },
      { id: 'archive', label: t('coding.session.archive'), icon: Archive, onSelect: base.onArchive },
    );
  }
  return entries;
}

/** The row's menu: right-click, or ⇧F10 on the row. */
export function useChatRowMenu(session: Session, base: ChatRowMenuBase): ReturnType<ReturnType<typeof useRowMenu>> {
  const t = useT();
  const actions = useContext(ChatRowActionsContext);
  return useRowMenu()(session.name ?? '', () => chatRowMenuEntries(session, base, actions, t));
}
