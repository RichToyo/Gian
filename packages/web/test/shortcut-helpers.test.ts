import { describe, expect, it } from 'vitest';
import {
  acceleratorDisplayParts,
  acceleratorFromEvent,
  comboDisplayParts,
  comboFromEvent,
  comboMatches,
} from '../src/shortcut-prefs.js';

describe('shortcut display helpers', () => {
  it('maps combo tokens to keycaps', () => {
    expect(comboDisplayParts('alt+space')).toEqual(['⌥', '␣']);
    expect(comboDisplayParts('mod+tab')).toEqual(['⌘', '⇥']);
    expect(comboDisplayParts('alt+shift+up')).toEqual(['⌥', '⇧', '↑']);
    expect(comboDisplayParts('alt+down')).toEqual(['⌥', '↓']);
  });

  it('maps Electron accelerators while keeping control distinct', () => {
    expect(acceleratorDisplayParts('Control+Shift+Tab')).toEqual(['⌃', '⇧', '⇥']);
    expect(acceleratorDisplayParts('')).toEqual([]);
  });
});

describe('comboFromEvent', () => {
  it('returns null for modifier-only presses and supports navigation keys', () => {
    expect(comboFromEvent(new KeyboardEvent('keydown', { key: 'Meta' }))).toBeNull();
    expect(comboFromEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe('up');
  });

  it('normalizes letters with mod and matches a combo string', () => {
    const event = new KeyboardEvent('keydown', { key: 'u', metaKey: true });
    expect(comboFromEvent(event)).toBe('mod+u');
    expect(comboMatches(event, 'mod+u')).toBe(true);
    expect(comboMatches(event, 'mod+k')).toBe(false);
  });

  it('keeps Command and Control distinct for Electron accelerators', () => {
    expect(acceleratorFromEvent(new KeyboardEvent('keydown', { key: 'Meta' }))).toBeNull();
    expect(acceleratorFromEvent(new KeyboardEvent('keydown', {
      key: 'a',
      ctrlKey: true,
      shiftKey: true,
    }))).toBe('Control+Shift+A');
  });
});
