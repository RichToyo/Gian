import { useEffect, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { Session } from '@gian/shared';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import { clickedElsewhere, leaveBox, messageBoxOf } from '../components/composer/box-caret.js';
import { peekSteerCached, queueSendNowEnabled } from '../components/composer/capabilities.js';
import { comboMatches, FIXED_KEYS, useKeymap, type AppCommand } from '../shortcut-prefs.js';
import type { ViewId } from '../workbench/views.js';
import { loadImSidebarView, saveImSidebarView } from '../conversations/section-collapse.js';

interface UseAppShortcutsInput {
  authenticated: boolean;
  activeSessionId: string | null;
  sessionsRef: RefObject<Session[]>;
  /** All shortcut commands dispatch through the operation layer (Session in
   *  Phase 2a; ⌘Enter queue.sendNow in Phase 2b). */
  ops: OperationDispatcher;
  paletteOpen: boolean;
  /** A modal owns keyboard focus; global navigation/mutation shortcuts must
   *  not operate the obscured app behind it. */
  disabled?: boolean;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  /** Layout, navigation and tool commands are App-owned because their state
   *  spans the topbar, workbench and route controllers. */
  onCommand?: (command: AppCommand) => void;
  /** The rail's IM and Bots (SCOPE_SHORTCUTS). */
  onScope?: (scope: ViewId) => void;
  /** NEW_TAB_SHORTCUT and REOPEN_TAB_SHORTCUT. */
  onNewTab?: () => void;
  onReopenTab?: () => void;
}

/** IM and Bots from the keyboard (v0.8.4). Fixed, like IM_SHORTCUTS below: the
 *  Host only stores the commands it knows. They work while typing too. */
export const SCOPE_SHORTCUTS: ReadonlyArray<{ scope: Exclude<ViewId, 'files'>; combo: string; label: string }> = [
  { scope: 'im', combo: FIXED_KEYS['scope.im'], label: 'shell.keys.im' },
  { scope: 'bots', combo: FIXED_KEYS['scope.bots'], label: 'shell.keys.bots' },
];

/** A new tab (v0.8.4), fixed as well. In the Browser panel it is a tab there. */
export const NEW_TAB_SHORTCUT = { combo: FIXED_KEYS['tab.new'], label: 'shell.keys.newTab' } as const;
/** The tab closed last, again (v0.8.4). */
export const REOPEN_TAB_SHORTCUT = { combo: FIXED_KEYS['tab.reopen'], label: 'shell.keys.reopenTab' } as const;
/** The tab beside itself; App.tsx listens to it. */
export const SPLIT_TAB_SHORTCUT = { combo: FIXED_KEYS['tab.split'], label: 'tabs.splitRight' } as const;

/** What works while the caret is in a message box, too (v0.8.5): what shows and
 *  hides beside it. ⌘B is bold there, so the sidebar is not among them. */
export const WHILE_WRITING: ReadonlySet<AppCommand> = new Set<AppCommand>([
  'layout.togglePanel2', 'layout.togglePanel3', 'tool.files', 'tool.diffs', 'tool.history', 'tool.sideChat', 'tool.browser', 'tool.terminal',
]);

/** Keys the words need, for somebody who gave one of them to a command. */
const OF_THE_WORDS = new Set(['a', 'b', 'c', 'e', 'i', 'u', 'v', 'x', 'y', 'z', 'enter', 'tab', 'space', 'backspace', 'delete', 'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown']);
function worksInBox(command: AppCommand, combo: string): boolean {
  if (!WHILE_WRITING.has(command)) return false;
  const parts = combo.split('+');
  const key = parts.pop()!;
  if (/^f\d+$/.test(key)) return true;
  if (!parts.some(part => part === 'mod' || part === 'cmd' || part === 'ctrl')) return false;
  return !OF_THE_WORDS.has(key) || (parts.includes('alt') && key.length === 1);
}

/** A word of an input method is being written: its keys are not shortcuts. */
const composing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

export function useAppShortcuts({
  authenticated,
  activeSessionId,
  sessionsRef,
  ops,
  paletteOpen,
  disabled = false,
  setPaletteOpen,
  onCommand,
  onScope,
  onNewTab,
  onReopenTab,
}: UseAppShortcutsInput): void {
  const keymap = useKeymap();
  const tabs = useRef({ onNewTab, onReopenTab });
  tabs.current = { onNewTab, onReopenTab };

  useEffect(() => {
    if (disabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (composing(event)) return;
      if (comboMatches(event, keymap['app.quickSwitcher'])) {
        event.preventDefault();
        setPaletteOpen(open => !open);
      }
      if (event.key === 'Escape' && paletteOpen && !event.defaultPrevented) setPaletteOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [disabled, keymap, paletteOpen, setPaletteOpen]);

  useEffect(() => {
    if (!authenticated || disabled) return;

    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || composing(event)) return;
      const target = event.target as HTMLElement | null;
      const box = messageBoxOf(target);
      const tag = target?.tagName ?? '';
      // A page and the dialog over it go away together, with what was typed.
      const inDialog = !!target?.closest?.('[aria-modal="true"]');
      const editing = tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable;
      if (comboMatches(event, keymap['session.sendOrSteer'])) {
        const session = activeSessionId
          ? sessionsRef.current?.find(candidate => candidate.id === activeSessionId)
          : undefined;
        if (
          activeSessionId
          && session
          && queueSendNowEnabled({
            executor: session.executor,
            steerAdvertised: peekSteerCached(session.executor, session.agent_id),
            completed: session.completed_at != null,
          })
        ) {
          event.preventDefault();
          // Pending policy: the dispatcher's duplicate guard blocks repeat
          // triggers while one drain is in flight.
          ops.dispatch('queue.sendNow', { sessionId: activeSessionId });
        }
        return;
      }
      if (comboMatches(event, keymap['workbench.closeTab'])) {
        event.preventDefault();
        onCommand?.('workbench.closeTab');
        return;
      }
      // Back and Forward work while typing too. The file editor and the Browser
      // panel take these keys first where they mean something of their own.
      const move = (['navigation.back', 'navigation.forward'] as const).find(command => comboMatches(event, keymap[command]));
      if (move) {
        event.preventDefault();
        if (!inDialog) onCommand?.(move);
        return;
      }
      // A user's own binding of the same keys wins (checked below).
      const scope = SCOPE_SHORTCUTS.find(item => comboMatches(event, item.combo)
        && !Object.values(keymap).some(combo => comboMatches(event, combo)));
      if (scope) {
        event.preventDefault();
        if (box && !inDialog) leaveBox(box);
        if (!inDialog) onScope?.(scope.scope);
        return;
      }
      const onTab = comboMatches(event, NEW_TAB_SHORTCUT.combo) ? tabs.current.onNewTab
        : comboMatches(event, REOPEN_TAB_SHORTCUT.combo) ? tabs.current.onReopenTab : undefined;
      if (onTab && !target?.closest?.('.browser-panel') && !Object.values(keymap).some(combo => comboMatches(event, combo))) {
        event.preventDefault();
        if (!inDialog) onTab();
        return;
      }
      if (box) {
        const command = [...WHILE_WRITING].find(item => comboMatches(event, keymap[item]) && worksInBox(item, keymap[item]!));
        if (command && !inDialog) {
          event.preventDefault();
          leaveBox(box);
          onCommand?.(command);
        }
        return;
      }
      if (editing) return;
      if (comboMatches(event, keymap['session.archive'])) {
        if (activeSessionId) {
          event.preventDefault();
          ops.dispatch('session.archive', { sessionId: activeSessionId, archived: true });
        }
        return;
      }
      for (const command of Object.keys(keymap) as AppCommand[]) {
        if (command === 'app.quickSwitcher'
          || command === 'session.sendOrSteer'
          || command === 'workbench.closeTab'
          || command === 'session.archive') continue;
        if (!comboMatches(event, keymap[command])) continue;
        event.preventDefault();
        onCommand?.(command);
        return;
      }
    }

    const onPointer = (event: PointerEvent) => clickedElsewhere(event.target);
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer, true);
    };
  }, [
    activeSessionId,
    authenticated,
    disabled,
    keymap,
    onCommand,
    onScope,
    ops,
    sessionsRef,
  ]);
}

// ── v0.8.2 WS-5c: IM bindings (im.md §11) ──────────────────────────────────

/** The IM keys, in the order Settings › Shortcuts lists them under
 *  "Conversations" (`group`). Fixed bindings: they are not AppCommands. */
export const IM_SHORTCUTS: ReadonlyArray<{ id: string; combo: string; label: string; group: 'im.keys.group' }> = [
  { id: 'editLast', combo: 'up', label: 'im.keys.editLast', group: 'im.keys.group' },
  { id: 'escape', combo: FIXED_KEYS['layer.close'], label: 'im.keys.escape', group: 'im.keys.group' },
  { id: 'previous', combo: 'alt+up', label: 'im.keys.previous', group: 'im.keys.group' },
  { id: 'next', combo: 'alt+down', label: 'im.keys.next', group: 'im.keys.group' },
  { id: 'previousUnread', combo: 'alt+shift+up', label: 'im.keys.previousUnread', group: 'im.keys.group' },
  { id: 'nextUnread', combo: 'alt+shift+down', label: 'im.keys.nextUnread', group: 'im.keys.group' },
  { id: 'unreads', combo: FIXED_KEYS['im.unreads'], label: 'im.keys.unreads', group: 'im.keys.group' },
  { id: 'reply', combo: FIXED_KEYS['im.reply'], label: 'im.keys.reply', group: 'im.keys.group' },
  { id: 'edit', combo: FIXED_KEYS['im.edit'], label: 'im.keys.edit', group: 'im.keys.group' },
  { id: 'search', combo: FIXED_KEYS['im.search'], label: 'im.keys.search', group: 'im.keys.group' },
];

/** The conversation rows of the IM sidebar, in the order shown. */
function sidebarRows(sidebar: HTMLElement): HTMLElement[] {
  return [...sidebar.querySelectorAll<HTMLElement>('.side-sec .side-row[data-opens]')];
}

/** Moves to the previous / next conversation (`unread`: the previous / next unread one, wrapping). */
export function moveInImSidebar(sidebar: HTMLElement, step: 1 | -1, unread: boolean): boolean {
  const rows = sidebarRows(sidebar);
  if (rows.length === 0) return false;
  const at = rows.findIndex(row => row.getAttribute('aria-current') === 'page');
  let target: HTMLElement | undefined;
  if (unread) {
    const start = at < 0 ? (step > 0 ? -1 : rows.length) : at;
    for (let i = 1; i <= rows.length; i += 1) {
      const row = rows[(((start + step * i) % rows.length) + rows.length) % rows.length]!;
      if (row !== rows[at] && row.dataset.unread === 'true') { target = row; break; }
    }
  } else {
    const next = at < 0 ? (step > 0 ? 0 : rows.length - 1) : at + step;
    target = rows[next];
  }
  if (!target) return false;
  target.click();
  return true;
}

/**
 * The IM sidebar keys (im.md §11): ⌥↑ / ⌥↓ previous / next conversation,
 * ⌥⇧↑ / ⌥⇧↓ previous / next unread one, ⌘⇧A toggles the Unreads view.
 * They work while typing too (none of them is a text edit). Mounted by
 * the IM sidebar; ↑, Esc, R and E belong to the open conversation.
 */
export function useImShortcuts({ enabled, sidebar }: { enabled: boolean; sidebar: RefObject<HTMLElement | null> }): void {
  useEffect(() => {
    if (!enabled) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const root = sidebar.current;
      if (!root) return;
      if (comboMatches(event, FIXED_KEYS['im.unreads'])) {
        event.preventDefault();
        saveImSidebarView(loadImSidebarView() === 'unreads' ? 'all' : 'unreads');
        return;
      }
      for (const [combo, step, unread] of [['alt+up', -1, false], ['alt+down', 1, false], ['alt+shift+up', -1, true], ['alt+shift+down', 1, true]] as const) {
        if (!comboMatches(event, combo)) continue;
        if (moveInImSidebar(root, step, unread)) event.preventDefault();
        return;
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [enabled, sidebar]);
}
