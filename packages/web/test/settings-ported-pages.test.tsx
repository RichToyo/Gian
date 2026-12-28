import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  DEFAULT_LAYOUT_PREFERENCES,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_TOOL_PREFERENCES,
} from '@gian/shared';
import type { SystemConfig } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../src/api.js';
import { renderSettingsPage } from './settings-page-harness.js';
import { choose, optionsOf } from './select.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn(async patch => ({ ...config(), ...patch })),
    loadAgents: vi.fn().mockResolvedValue([]),
    loadProxies: vi.fn().mockResolvedValue([]),
  };
});

function config(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    host: '127.0.0.1', port: 8991, workspace_root: '~/Coding',
    theme: 'warm', accent: 'ember', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    keymap: { preset: 'default', bindings: {} },
    layout: { ...DEFAULT_LAYOUT_PREFERENCES },
    tools: structuredClone(DEFAULT_TOOL_PREFERENCES),
    default_claude_model: '', default_claude_effort: '',
    default_codex_model: '', default_codex_effort: '',
    auth_username: '', external_editors: [], open_apps: {},
    ...overrides,
  };
}

// v0.8.2 WS-3b: moved from settings-redesign.test.tsx with the Files & Git,
// Shortcuts, Terminal and Archive pages (SettingsBody rendered these
// sections before; the registry pages render them now).
describe('Settings › ported pages (moved from the Panel-2 redesign tests)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps Archive as its own page (Workspaces moved to the rail)', () => {
    renderSettingsPage('archive', config(), { workspaces: [] });
    expect(screen.getByTestId('settings-archive-page')).toBeTruthy();
    expect(document.getElementById('settings-section-appearance')).toBeNull();
    // The Workspaces management page is gone (2026-09-06).
    expect(screen.queryByTestId('settings-workspaces-page')).toBeNull();
  });

  it('replaces every Settings slider with a minus/value/plus stepper', async () => {
    renderSettingsPage('terminal', config());
    expect(screen.queryAllByRole('slider')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Increase Line height' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({
      terminal: expect.objectContaining({ line_height: DEFAULT_TERMINAL_PREFERENCES.line_height + 0.05 }),
    }));
  });

  it('keeps each boolean switch label visible only once', () => {
    renderSettingsPage('files', config());
    expect(screen.getAllByText('Show hidden files')).toHaveLength(1);
    expect(screen.getByRole('switch', { name: 'Show hidden files' })).toBeTruthy();
  });

  it('uses command-based Keymap entries without Provider or approval commands', () => {
    renderSettingsPage('shortcuts', config());
    expect(screen.queryByText('Later')).toBeNull(); // it is for messages (v0.8.5)
    expect(screen.queryByText('New Claude session')).toBeNull();
    expect(screen.queryByText('New Codex session')).toBeNull();
    expect(screen.queryByText(/allow once/i)).toBeNull();
    const terminalCapture = document.querySelector<HTMLButtonElement>('.shortcut-capture[aria-label="Terminal"]');
    expect(terminalCapture?.textContent).toBe('⌘6');
  });

  // WS-7: the fixed IM keys (IM_SHORTCUTS, im.md §11) in their own card
  // under Conversations, read-only, filtered by the header search.
  it('lists the IM keys in their own card under Conversations', () => {
    renderSettingsPage('shortcuts', config());
    const section = screen.getByTestId('settings8-shortcuts-conversations');
    const card = screen.getByTestId('settings8-shortcuts-im');
    expect(section.contains(card)).toBe(true);
    expect(card.textContent).toContain('Next unread conversation');
    expect(card.textContent).toContain('⌥⇧↓');
    expect(card.textContent).toContain('Show or hide the Unreads view');
    expect(card.textContent).toContain('⌘⇧A');
    expect(card.textContent).toContain('Search this conversation');
    expect(card.querySelectorAll('.set-shortcut')).toHaveLength(10);
    expect(card.querySelector('button')).toBeNull();
    fireEvent.change(screen.getByTestId('settings8-shortcuts-search'), { target: { value: 'unread' } });
    expect(screen.getByTestId('settings8-shortcuts-im').querySelectorAll('.set-shortcut')).toHaveLength(3);
    fireEvent.change(screen.getByTestId('settings8-shortcuts-search'), { target: { value: 'terminal' } });
    expect(screen.queryByTestId('settings8-shortcuts-im')).toBeNull();
  });

  // 0.8.3 WS-1: Option-click opens a link in the default browser. One fixed,
  // read-only row under Navigation, found by its label or the modifier words.
  it('lists the fixed keys under Navigation (IM, Bots, Option-click on a link) and finds them by search', () => {
    renderSettingsPage('shortcuts', config());
    const section = screen.getByTestId('settings8-shortcuts-navigation');
    const card = screen.getByTestId('settings8-shortcuts-links');
    expect(section.contains(card)).toBe(true);
    const rows = () => [...screen.getByTestId('settings8-shortcuts-links').querySelectorAll('.set-shortcut .ui-row-label')].map(label => label.textContent);
    expect(rows()).toEqual(['Show IM', 'Show Bots', 'New tab', 'Reopen closed tab', 'Split right', 'Open in a tab behind the one you see', 'Open a link in your default browser']);
    expect([...card.querySelectorAll('.set-shortcut:last-child kbd')].map(kbd => kbd.textContent)).toEqual(['⌥', 'Click']);
    expect(card.querySelector('button')).toBeNull();
    const search = screen.getByTestId('settings8-shortcuts-search');
    for (const query of ['default browser', 'option', 'alt']) {
      fireEvent.change(search, { target: { value: query } });
      expect(rows()).toEqual(['Open a link in your default browser']);
    }
    fireEvent.change(search, { target: { value: 'click' } });
    expect(rows()).toEqual(['Open in a tab behind the one you see', 'Open a link in your default browser']);
    fireEvent.change(search, { target: { value: 'show bots' } });
    expect(rows()).toEqual(['Show Bots']);
    fireEvent.change(search, { target: { value: 'unread' } });
    expect(screen.queryByTestId('settings8-shortcuts-links')).toBeNull();
    fireEvent.change(search, { target: { value: 'terminal' } });
    expect(screen.queryByTestId('settings8-shortcuts-links')).toBeNull();
  });

  // v0.8.5: thirteen settings nothing looked at went from the pages. The Host still keeps what was saved in them.
  it('has no rows for what nothing looks at, and keeps what is saved there', async () => {
    const tools = structuredClone(DEFAULT_TOOL_PREFERENCES);
    const saved = { ...tools, diffs: { ...tools.diffs, layout: 'stacked' as const }, history: { ...tools.history, show_graph: false }, side_chat: { ...tools.side_chat, open_after_create: false }, terminal: { ...tools.terminal, bell: true } };
    const { unmount } = renderSettingsPage('files', { ...config(), tools: saved });
    expect(screen.getAllByRole('region').map(section => section.querySelector('h3')?.textContent)).toEqual(['Repos', 'Files']);
    expect([...screen.getAllByRole('switch'), ...screen.getAllByRole('combobox')].map(control => control.closest('.ui-row')!.querySelector('.ui-row-label')!.textContent)).toEqual([
      'Show hidden files', 'Search in build and cache folders', 'Reveal the active file', 'Open files on',
    ]);
    fireEvent.click(screen.getAllByRole('switch')[0]!);
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ tools: { ...saved, files: { ...saved.files, show_hidden_files: !saved.files.show_hidden_files } } }));
    unmount();
    renderSettingsPage('terminal', { ...config(), tools: saved });
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(screen.queryByText('Behavior')).toBeNull();
  });
});

describe('Settings › app data for the ported pages', () => {
  // v0.8.2 WS-6a: App passes appData itself, so the fallback that read it
  // from the hosted SettingsBody element (renderLegacy) went with it.
  it('reads apps from the host appData App passes', () => {
    renderSettingsPage('openwith', config(), { apps: ['Cursor'] });
    const add = screen.getByRole('combobox', { name: 'Add application' }) as HTMLButtonElement;
    expect(optionsOf(add).map(option => option.value)).toContain('Cursor');
    expect(document.getElementById('settings-section-appearance')).toBeNull();
  });

  it('renders with no app data at all (empty lists)', () => {
    renderSettingsPage('openwith', config(), {}, { appData: undefined });
    expect(document.getElementById('settings-section-openwith')).not.toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Add application' })).toBeNull();
  });
});
