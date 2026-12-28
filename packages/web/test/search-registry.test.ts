/**
 * Static search registry (Issue #168 / 0.6.7): settings keyed by real
 * section anchors, commands by real keymap command ids; locale titles plus
 * English aliases; availability predicates; deterministic ranking.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KEYMAP_COMMANDS } from '@gian/shared';
import { EN } from '../src/i18n/en.js';
import {
  COMMANDS_SEARCH_REGISTRY,
  SETTINGS_SEARCH_REGISTRY,
  matchRegistryEntries,
  settingAnchorId,
  type SearchPaletteContext,
} from '../src/search/registry.js';
import { getKeymap } from '../src/shortcut-prefs.js';

const FULL_CONTEXT: SearchPaletteContext = {
  hasActiveSession: true,
  workbenchActive: true,
  canGoBack: true,
  canGoForward: true,
  inspectorAvailable: true,
  browserAvailable: true,
};

const englishTitles = (entry: { titleKey: string }) => [EN[entry.titleKey] ?? entry.titleKey];

describe('search registry', () => {
  it('every registry command is a real keymap command with a real label', () => {
    const known = new Set<string>(KEYMAP_COMMANDS);
    for (const entry of COMMANDS_SEARCH_REGISTRY) {
      expect(known.has(entry.command)).toBe(true);
      expect(typeof EN[entry.titleKey]).toBe('string');
    }
  });

  it('offers no New task: the Tasks view is gone (owner 2026-12-07), and its old key runs nothing', () => {
    expect(COMMANDS_SEARCH_REGISTRY.map(entry => entry.command)).not.toContain('task.new');
    expect(KEYMAP_COMMANDS).not.toContain('task.new');
    expect(getKeymap()).not.toHaveProperty(['task.new']);
    expect(getKeymap()['session.new']).toBe('mod+n');
  });

  it('every settings entry resolves to a real section label', () => {
    for (const entry of SETTINGS_SEARCH_REGISTRY) {
      expect(typeof EN[entry.titleKey]).toBe('string');
    }
  });

  it('finds what belongs to a theme by the words on its page', () => {
    for (const words of ['Window gradient', 'Rail scrim', 'Darker sidebar', 'light skin', 'dark skin', 'custom theme']) {
      expect(matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, words, englishTitles)[0]?.entry.navKey, words).toBe('appearance');
    }
    expect(matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, 'chat font', englishTitles).map(match => match.entry.id)).toEqual(['chat.fontSize', 'chat.fontFamily']);
  });

  it('matches titles case-insensitively and ranks exact > prefix > substring > alias', () => {
    const matches = matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, 'notifications', englishTitles);
    expect(matches[0]?.entry.navKey).toBe('notifications');
    expect(matches[0]?.rank).toBe(0);

    const alias = matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, 'alerts', englishTitles);
    expect(alias.map(match => match.entry.navKey)).toContain('notifications');
    expect(alias[0]?.rank).toBe(3);
  });

  it('does not expose the removed Language setting', () => {
    expect(SETTINGS_SEARCH_REGISTRY.some(entry => entry.id === 'appearance.language')).toBe(false);
    expect(matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, 'language', englishTitles)).toEqual([]);
  });

  it('unavailable commands are excluded by their predicate', () => {
    const rename = COMMANDS_SEARCH_REGISTRY.find(entry => entry.command === 'session.rename')!;
    expect(rename.available(FULL_CONTEXT)).toBe(true);
    expect(rename.available({ ...FULL_CONTEXT, hasActiveSession: false })).toBe(false);
    const panel3 = COMMANDS_SEARCH_REGISTRY.find(entry => entry.command === 'layout.togglePanel3')!;
    expect(panel3.available({ ...FULL_CONTEXT, inspectorAvailable: false })).toBe(false);
    const settings = COMMANDS_SEARCH_REGISTRY.find(entry => entry.command === 'app.settings')!;
    expect(settings.available({ ...FULL_CONTEXT, hasActiveSession: false, workbenchActive: false })).toBe(true);
  });

  it('matches partial English titles', () => {
    const matches = matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, 'notific', englishTitles);
    expect(matches.map(match => match.entry.navKey)).toContain('notifications');
  });

  it('control-level entries anchor to real rendered control ids', () => {
    const fontSize = SETTINGS_SEARCH_REGISTRY.find(entry => entry.id === 'chat.fontSize')!;
    expect(settingAnchorId(fontSize)).toBe('settings-control-chat.fontSize');
    const section = SETTINGS_SEARCH_REGISTRY.find(entry => entry.id === 'appearance')!;
    expect(settingAnchorId(section)).toBe('settings-section-appearance');
  });

  // WS-7: Run bots moved to the Agents page header; Appearance speaks the
  // 0.8.2 vocabulary and keeps the 0.8.1 words as aliases.
  it('finds Run bots in the Agents header, not under Chat', () => {
    const ids = matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, 'run bots', englishTitles).map(match => match.entry.id);
    expect(ids[0]).toBe('agents.bots');
    for (const alias of ['bots', 'assistants']) {
      expect(matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, alias, englishTitles).map(match => match.entry.id)).toContain('agents.bots');
    }
    const entry = SETTINGS_SEARCH_REGISTRY.find(item => item.id === 'agents.bots')!;
    expect(entry.navKey).toBe('executors');
    expect(settingAnchorId(entry)).toBe('settings-control-agents.bots');
    expect(SETTINGS_SEARCH_REGISTRY.some(item => item.id === 'chat.bots')).toBe(false);
  });

  it('names the Appearance controls in the 0.8.2 vocabulary, old words as aliases', () => {
    const first = (query: string) => matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, query, englishTitles)[0]?.entry.id;
    expect(first('appearance mode')).toBe('appearance.mode');
    for (const query of ['light skin', 'dark skin', 'saved themes', 'Harbor', 'Tidewater']) expect(first(query), query).toBe('appearance.themes');
    expect(first('Aubergine')).toBe('appearance.slackThemes');
    expect(first('translucent sidebar')).toBe('appearance.sidebarTranslucency');
    expect(first('sidebar opacity')).toBe('appearance.sidebarOpacity');
    expect(first('zoom')).toBe('appearance.zoom');
    const ids = (query: string) => matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, query, englishTitles).map(match => match.entry.id);
    expect(ids('theme')).toEqual(expect.arrayContaining(['appearance.mode', 'appearance.themes']));
    expect(ids('accent')).toContain('appearance.themes');
    expect(ids('frame transparency')).toContain('appearance.sidebarTranslucency');
    const titles = SETTINGS_SEARCH_REGISTRY.map(entry => entry.titleKey);
    for (const old of ['settings.appearance.theme', 'settings.appearance.accent', 'settings.appearance.frameOpacity']) expect(titles).not.toContain(old);
  });

  it('every control anchor is an id the source renders', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path); else if (path.endsWith('.tsx')) files.push(path);
      }
    };
    walk('src');
    const source = files.map(file => readFileSync(file, 'utf8')).join('\n');
    for (const entry of SETTINGS_SEARCH_REGISTRY) {
      if (entry.control) expect(source, entry.id).toContain(`settings-control-${entry.control}`);
    }
  });

  it('an empty or blank query matches nothing', () => {
    expect(matchRegistryEntries(SETTINGS_SEARCH_REGISTRY, '  ', englishTitles)).toEqual([]);
  });
});
