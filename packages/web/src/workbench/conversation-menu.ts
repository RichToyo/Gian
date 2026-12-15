import {
  Archive,
  Brain,
  CalendarClock,
  Copy,
  Download,
  GitFork,
  Link,
  Mail,
  MessagesSquare,
  Palette,
  Pause,
  Pencil,
  Pin,
  Play,
  RefreshCw,
  SquarePen,
  Trash2,
} from 'lucide-react';
import type { SessionMenuActions } from '../components/PathBreadcrumb.js';
import type { ContextMenuEntry } from '../components/ContextMenu.js';

/** Actions of the conversation menu beyond the session menu's own. */
export interface ConversationMenuExtras {
  /** "Open side chat": a new side chat, as a tab in the other pane. */
  sideChat?: { disabled?: boolean; title?: string; onOpen: () => void } | null;
  /** "Schedule…" (Q9, a Session's ▾ menu): a new automation targeting this
   *  Session. Disabled with the reason where the adapter can't create. */
  schedule?: { disabled?: boolean; title?: string; onOpen: () => void } | null;
  /** The conversation's side chats, to reopen ("Side chats (N) ›"). */
  sideChats?: Array<{ id: string; label: string; onOpen: () => void }>;
  /** "Pin Summary beside" (a Summary tab in the other pane); a bot's
   *  conversation pins its Activity instead. */
  onPinSummary?: (() => void) | null;
  onExport?: (() => void) | null;
  onCopyLink?: (() => void) | null;
  onArchive?: (() => void) | null;
  /** "Left" or "right": names the pane things open in. */
  otherSide: 'left' | 'right';
  /** A bot's conversation: Edit instructions, Open memory, Pause bot
   *  instead of Fork and Export. */
  bot?: {
    paused: boolean;
    onEditInstructions: () => void;
    onEditLook: () => void;
    onOpenMemory: () => void;
    onTogglePause: () => void;
    onDelete: () => void;
  } | null;
}

/**
 * The conversation menu (0.7.0 mockup): the title's caret in the title bar
 * and the last segment of the top bar's path open the same list — Rename,
 * Fork, side chat, Pin Summary beside, Export as Markdown,
 * Copy link, Archive (plus Mark as unread and Force recover, kept from the
 * session menu). A bot's: Rename, Edit instructions, Open memory, side
 * chat, Pin Activity beside, Copy link, Pause bot, Archive.
 */
export function conversationMenuEntries(
  menu: SessionMenuActions | null,
  extras: ConversationMenuExtras,
  t: (key: string) => string,
): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = [];
  const bot = extras.bot ?? null;
  if (menu) {
    entries.push({ id: 'rename', label: t('path.menu.rename'), icon: Pencil, shortcut: 'F2', onSelect: menu.onRename });
    if (menu.forkHead && !bot) {
      entries.push({
        id: 'fork',
        label: t('fork.title'),
        icon: GitFork,
        disabled: menu.forkHead.disabled,
        ...(menu.forkHead.title ? { title: menu.forkHead.title } : {}),
        onSelect: menu.forkHead.onFork,
      });
    }
  }
  if (bot) {
    entries.push({ id: 'bot-instructions', label: t('bot.menu.editInstructions'), icon: SquarePen, onSelect: bot.onEditInstructions });
    entries.push({ id: 'bot-look', label: t('bot.menu.look'), icon: Palette, onSelect: bot.onEditLook });
    entries.push({ id: 'bot-memory', label: t('bot.menu.openMemory'), icon: Brain, onSelect: bot.onOpenMemory });
    entries.push({ kind: 'separator', id: 'sep-bot' });
  }
  if (extras.sideChat) {
    entries.push({
      id: 'side-chat',
      label: t('convMenu.openSideChat'),
      icon: MessagesSquare,
      disabled: extras.sideChat.disabled,
      ...(extras.sideChat.title ? { title: extras.sideChat.title } : {}),
      onSelect: extras.sideChat.onOpen,
    });
  }
  if (extras.sideChats && extras.sideChats.length > 0) {
    entries.push({
      id: 'side-chats',
      label: t('convMenu.sideChats').replace('{n}', String(extras.sideChats.length)),
      icon: MessagesSquare,
      onSelect: () => undefined,
      submenu: extras.sideChats.map(entry => ({ id: `side-chat-${entry.id}`, label: entry.label, onSelect: entry.onOpen })),
    });
  }
  if (extras.schedule && !bot) {
    entries.push({
      id: 'schedule',
      label: t('convMenu.schedule'),
      icon: CalendarClock,
      disabled: extras.schedule.disabled,
      ...(extras.schedule.title ? { title: extras.schedule.title, hint: t('auto8.unavailable.short') } : {}),
      onSelect: extras.schedule.onOpen,
    });
  }
  if (extras.onPinSummary) {
    // A bot pins its Activity; a chat its Summary.
    const what = bot ? 'Activity' : 'Summary';
    entries.push({
      id: 'pin-summary',
      label: t(extras.otherSide === 'left' ? `convMenu.pin${what}Left` : `convMenu.pin${what}Right`),
      icon: Pin,
      onSelect: extras.onPinSummary,
    });
  }
  entries.push({ kind: 'separator', id: 'sep-share' });
  if (extras.onExport && !bot) entries.push({ id: 'export', label: t('convMenu.export'), icon: Download, onSelect: extras.onExport });
  if (menu?.onCopyName) entries.push({ id: 'copy-name', label: t('path.menu.copyName'), icon: Copy, onSelect: menu.onCopyName });
  if (extras.onCopyLink) entries.push({ id: 'copy-link', label: t('convMenu.copyLink'), icon: Link, onSelect: extras.onCopyLink });
  if (menu?.onMarkUnread) entries.push({ id: 'mark-unread', label: t('path.menu.markUnread'), icon: Mail, onSelect: menu.onMarkUnread });
  entries.push({ kind: 'separator', id: 'sep-end' });
  if (menu?.onForceRecover) {
    entries.push({
      id: 'recover',
      label: t(menu.recovering ? 'path.menu.recovering' : 'path.menu.forceRecover'),
      icon: RefreshCw,
      disabled: menu.recovering,
      onSelect: menu.onForceRecover,
    });
  }
  if (bot) {
    entries.push({
      id: 'bot-pause',
      label: t(bot.paused ? 'bot.menu.resume' : 'bot.menu.pause'),
      icon: bot.paused ? Play : Pause,
      onSelect: bot.onTogglePause,
    });
  }
  if (extras.onArchive) entries.push({ id: 'archive', label: t('coding.session.archive'), icon: Archive, onSelect: extras.onArchive });
  if (bot) entries.push({ id: 'bot-delete', label: t('bot.menu.delete'), icon: Trash2, danger: true, onSelect: bot.onDelete });
  return entries;
}
