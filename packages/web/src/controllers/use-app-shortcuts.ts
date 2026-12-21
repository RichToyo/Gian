import { useEffect } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { KeymapCommand, Session } from '@gian/shared';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import { peekSteerCached, queueSendNowEnabled } from '../components/composer/capabilities.js';
import { comboMatches, useKeymap } from '../shortcut-prefs.js';
import { canToggleLater } from '../workbench/tab-status.js';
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
  onCommand?: (command: KeymapCommand) => void;
}

export function useAppShortcuts({
  authenticated,
  activeSessionId,
  sessionsRef,
  ops,
  paletteOpen,
  disabled = false,
  setPaletteOpen,
  onCommand,
}: UseAppShortcutsInput): void {
  const keymap = useKeymap();

  useEffect(() => {
    if (disabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (comboMatches(event, keymap['app.quickSwitcher'])) {
        event.preventDefault();
        setPaletteOpen(open => !open);
      }
      if (event.key === 'Escape' && paletteOpen) setPaletteOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [disabled, keymap, paletteOpen, setPaletteOpen]);

  useEffect(() => {
    if (!authenticated || disabled) return;

    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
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
      if (editing) return;
      if (comboMatches(event, keymap['session.later'])) {
        if (activeSessionId) {
          event.preventDefault();
          // Later toggles: a Done conversation goes in, one in Later comes out.
          const session = sessionsRef.current?.find(candidate => candidate.id === activeSessionId);
          if (session && canToggleLater(session)) {
            ops.dispatch('session.setLater', { sessionId: activeSessionId, later: !session.later_at });
          }
        }
        return;
      }
      if (comboMatches(event, keymap['session.archive'])) {
        if (activeSessionId) {
          event.preventDefault();
          ops.dispatch('session.archive', { sessionId: activeSessionId, archived: true });
        }
        return;
      }
      for (const command of Object.keys(keymap) as KeymapCommand[]) {
        if (command === 'app.quickSwitcher'
          || command === 'session.sendOrSteer'
          || command === 'workbench.closeTab'
          || command === 'session.later'
          || command === 'session.archive') continue;
        if (!comboMatches(event, keymap[command])) continue;
        event.preventDefault();
        onCommand?.(command);
        return;
      }
    }

    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [
    activeSessionId,
    authenticated,
    disabled,
    keymap,
    onCommand,
    ops,
    sessionsRef,
  ]);
}

// ── v0.8.2 WS-5c: IM bindings (im.md §11) ──────────────────────────────────

/** The IM keys, in the order Settings › Shortcuts lists them under
 *  "Conversations" (`group`). Fixed bindings: they are not KeymapCommands. */
export const IM_SHORTCUTS: ReadonlyArray<{ id: string; combo: string; label: string; group: 'im.keys.group' }> = [
  { id: 'editLast', combo: 'up', label: 'im.keys.editLast', group: 'im.keys.group' },
  { id: 'escape', combo: 'escape', label: 'im.keys.escape', group: 'im.keys.group' },
  { id: 'previous', combo: 'alt+up', label: 'im.keys.previous', group: 'im.keys.group' },
  { id: 'next', combo: 'alt+down', label: 'im.keys.next', group: 'im.keys.group' },
  { id: 'previousUnread', combo: 'alt+shift+up', label: 'im.keys.previousUnread', group: 'im.keys.group' },
  { id: 'nextUnread', combo: 'alt+shift+down', label: 'im.keys.nextUnread', group: 'im.keys.group' },
  { id: 'unreads', combo: 'mod+shift+a', label: 'im.keys.unreads', group: 'im.keys.group' },
  { id: 'reply', combo: 'r', label: 'im.keys.reply', group: 'im.keys.group' },
  { id: 'edit', combo: 'e', label: 'im.keys.edit', group: 'im.keys.group' },
];

/** The conversation rows of the IM sidebar, in the order shown. */
function sidebarRows(sidebar: HTMLElement): HTMLElement[] {
  return [...sidebar.querySelectorAll<HTMLElement>('.ims-sec .ims-row')];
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
      if (comboMatches(event, 'mod+shift+a')) {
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
