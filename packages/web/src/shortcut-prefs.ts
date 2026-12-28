import { useSyncExternalStore } from 'react';
import type {
  KeymapCommand,
  KeymapPreferences,
  ShortcutAction,
} from '@gian/shared';
import {
  DEFAULT_KEYMAP_BINDINGS,
  DEFAULT_SHORTCUTS,
  KEYMAP_COMMANDS,
  resolveKeymap,
  resolveShortcuts,
} from '@gian/shared';

/** Resolved keyboard shortcuts (defaults + the user's settings.save
 *  overrides). Kept in a module store — like display-prefs — because the
 *  consumers (global keydown handlers, approval cards deep in the transcript
 *  tree) must not depend on prop drilling from App. App syncs the rendered
 *  config into here via `setShortcutOverrides`. */

/** A command Gian had until 0.8.5: Later is for messages. The Hosts still know its name, and
 *  somebody may have a key stored for it. That stays as it is, goes back with the others when
 *  one of them is saved, and here it does nothing: its keys are free. */
type FormerCommand = 'session.later';
export type AppCommand = Exclude<KeymapCommand, FormerCommand>;
export const APP_COMMANDS: readonly AppCommand[] = KEYMAP_COMMANDS.filter((command): command is AppCommand => command !== 'session.later');
type Keymap = Partial<Record<AppCommand, string>>;
const keymapOf = (preferences: KeymapPreferences | undefined): Keymap => {
  const { 'session.later': _, ...keys } = resolveKeymap(preferences);
  return keys;
};

/** Keys that cannot be changed: the Host stores only the commands it knows
 *  (AppCommand). With the keymap this is the one list of shortcuts; menus,
 *  tooltips, Settings and the key handlers all read it. */
export const FIXED_KEYS = {
  'scope.im': 'mod+alt+1',
  'scope.bots': 'mod+alt+2',
  'tab.new': 'mod+t',
  'tab.reopen': 'mod+shift+t',
  'tab.split': 'mod+\\',
  'folder.goto': 'mod+shift+g',
  'folder.open': 'mod+o',
  'format.bold': 'mod+b',
  'format.italic': 'mod+i',
  'format.strikethrough': 'mod+shift+x',
  'format.inlineCode': 'mod+e',
  'im.unreads': 'mod+shift+a',
  'im.reply': 'r',
  'im.edit': 'e',
  'im.search': 'mod+f',
  'layer.close': 'escape',
} as const;
export type KeyId = AppCommand | keyof typeof FIXED_KEYS;

export const comboOf = (id: KeyId): string | undefined =>
  (id in FIXED_KEYS ? FIXED_KEYS[id as keyof typeof FIXED_KEYS] : currentKeymap[id as AppCommand]);

/** The keys as they are written in menus and tooltips ("⌘⇧T"); empty when the
 *  command has none. */
export const keyText = (id: KeyId): string => {
  const combo = comboOf(id);
  return combo === 'escape' ? 'Esc' : comboDisplayParts(combo ?? '').join('');
};

let current: Record<ShortcutAction, string> = resolveShortcuts(undefined);
const listeners = new Set<() => void>();
let currentKeymap: Keymap = keymapOf(undefined);

export function setKeymapPreferences(preferences: KeymapPreferences | undefined): void {
  const next = keymapOf(preferences);
  const keys = new Set([...Object.keys(next), ...Object.keys(currentKeymap)] as AppCommand[]);
  if ([...keys].every(command => next[command] === currentKeymap[command])) return;
  currentKeymap = next;
  for (const listener of listeners) listener();
}

export function getKeymap(): Keymap {
  return currentKeymap;
}

export function useKeymap(): Keymap {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getKeymap,
  );
}

/** Normalize a keydown event into the canonical combo string
 *  ("mod+shift+k"). `mod` covers Cmd and Ctrl so a remapped shortcut works
 *  for both macOS and other platforms. Returns null for pure modifier
 *  presses and keys outside the remappable grammar. */
export function comboFromEvent(event: KeyboardEvent): string | null {
  const key = normalizedEventKey(event);
  if (!key) return null;
  if (key === 'meta' || key === 'control' || key === 'shift' || key === 'alt') return null;
  const parts: string[] = [];
  if (event.metaKey) parts.push('mod');
  else if (event.ctrlKey) parts.push('ctrl');
  if (event.shiftKey) parts.push('shift');
  if (event.altKey) parts.push('alt');
  parts.push(key);
  return parts.join('+');
}

function normalizedEventKey(event: KeyboardEvent): string | null {
  const physical: Record<string, string> = {
    Backquote: '`', BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.',
    Semicolon: ';', Equal: '=', Slash: '/', Minus: '-',
  };
  if (physical[event.code]) return physical[event.code]!;
  // With Option held macOS types a symbol for a digit: read the key itself.
  if (event.altKey && /^Digit\d$/.test(event.code ?? '')) return event.code.slice(5);
  const key = event.key.toLowerCase();
  if (key === ' ') return 'space';
  if (key === 'arrowleft') return 'left';
  if (key === 'arrowright') return 'right';
  if (key === 'arrowup') return 'up';
  if (key === 'arrowdown') return 'down';
  if (/^f(?:[1-9]|1[0-2])$/.test(key)) return key;
  if (/^[a-z0-9`\[\],.;=\/-]$/.test(key)) return key;
  if (['enter', 'escape', 'tab', 'backspace', 'delete', 'home', 'end', 'pageup', 'pagedown'].includes(key)) return key;
  return null;
}

export function comboMatches(event: KeyboardEvent, combo: string | undefined): boolean {
  if (!combo) return false;
  const parts = combo.split('+');
  const key = parts.at(-1);
  // The backslash is not among the keys somebody can choose (FIXED_KEYS has it).
  if (!key || (key === '\\' ? event.key : normalizedEventKey(event)) !== key) return false;
  const modifiers = new Set(parts.slice(0, -1));
  const modDown = event.metaKey || event.ctrlKey;
  if (modifiers.has('mod')) {
    if (!modDown) return false;
  } else {
    if (modifiers.has('cmd') !== event.metaKey) return false;
    if (modifiers.has('ctrl') !== event.ctrlKey) return false;
  }
  if (modifiers.has('shift') !== event.shiftKey) return false;
  if (modifiers.has('alt') !== event.altKey) return false;
  if (!modifiers.has('mod') && !modifiers.has('cmd') && !modifiers.has('ctrl')
    && (event.metaKey || event.ctrlKey)) return false;
  return true;
}

/** Split a combo into keycap display tokens ("mod+shift+k" → ["⌘","⇧","K"]). */
export function comboDisplayParts(combo: string): string[] {
  const parts = combo.split('+');
  return parts.map(part => {
    switch (part) {
      case 'mod': return '⌘';
      case 'cmd': return '⌘';
      case 'ctrl': return '⌃';
      case 'shift': return '⇧';
      case 'alt': return '⌥';
      case 'enter': return '⏎';
      case 'escape': return '⎋';
      case 'tab': return '⇥';
      case 'space': return '␣';
      case 'up': return '↑';
      case 'down': return '↓';
      case 'left': return '←';
      case 'right': return '→';
      default: return part.toUpperCase();
    }
  });
}

/** Build an Electron accelerator directly from a keydown, keeping Command
 *  and Control distinct (in-app combos collapse both into `mod`, which would
 *  lose information a global shortcut needs). Returns null for pure
 *  modifier presses. */
export function acceleratorFromEvent(event: KeyboardEvent): string | null {
  const key = event.key.toLowerCase();
  if (key === 'meta' || key === 'control' || key === 'shift' || key === 'alt') return null;
  let name: string | null = null;
  if (/^[a-z0-9]$/.test(key)) name = key.toUpperCase();
  else if (key === 'enter') name = 'Enter';
  else if (key === ' ') name = 'Space';
  else if (key === 'tab') name = 'Tab';
  if (!name) return null;
  const parts: string[] = [];
  if (event.metaKey) parts.push('Command');
  if (event.ctrlKey) parts.push('Control');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(name);
  return parts.join('+');
}

/** Keycap tokens for an Electron accelerator, preserving the ⌃/⌘
 *  distinction ("Control+Command+A" → ["⌃","⌘","A"]). */
export function acceleratorDisplayParts(accelerator: string): string[] {
  if (!accelerator) return [];
  return accelerator.split('+').map(part => {
    switch (part.toLowerCase()) {
      case 'command':
      case 'cmd':
      case 'commandorcontrol':
      case 'cmdorctrl':
        return '⌘';
      case 'control':
      case 'ctrl':
        return '⌃';
      case 'shift': return '⇧';
      case 'alt':
      case 'option':
        return '⌥';
      case 'enter':
      case 'return':
        return '⏎';
      case 'escape':
      case 'esc':
        return '⎋';
      case 'tab': return '⇥';
      case 'space': return '␣';
      default: return part.toUpperCase();
    }
  });
}

/** First conflicting action for a combo, excluding `self`. */
export function shortcutConflict(
  combo: string,
  self: ShortcutAction,
  map: Record<ShortcutAction, string> = current,
): ShortcutAction | null {
  for (const action of Object.keys(map) as ShortcutAction[]) {
    if (action !== self && map[action] === combo) return action;
  }
  return null;
}

/** True when a map entry differs from the built-in default (drives the
 *  per-row reset affordance). */
export function isShortcutCustomized(
  action: ShortcutAction,
  map: Record<ShortcutAction, string> = current,
): boolean {
  return map[action] !== DEFAULT_SHORTCUTS[action];
}

export function keymapConflict(
  binding: string,
  self: AppCommand,
  map: Keymap = currentKeymap,
): AppCommand | null {
  for (const command of Object.keys(map) as AppCommand[]) {
    if (command !== self && map[command] === binding) return command;
  }
  return null;
}

export function isKeymapCustomized(
  command: AppCommand,
  preferences: KeymapPreferences | undefined,
): boolean {
  return Object.hasOwn(preferences?.bindings ?? {}, command)
    || currentKeymap[command] !== DEFAULT_KEYMAP_BINDINGS[command];
}
