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
    expect(screen.getAllByText('Compact folders')).toHaveLength(1);
    expect(screen.getByRole('switch', { name: 'Compact folders' })).toBeTruthy();
  });

  it('uses command-based Keymap entries without Provider or approval commands', () => {
    renderSettingsPage('shortcuts', config());
    expect(screen.getByText('Later')).toBeTruthy();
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
    expect(card.querySelectorAll('.set-shortcut')).toHaveLength(9);
    expect(card.querySelector('button')).toBeNull();
    fireEvent.change(screen.getByTestId('settings8-shortcuts-search'), { target: { value: 'unread' } });
    expect(screen.getByTestId('settings8-shortcuts-im').querySelectorAll('.set-shortcut')).toHaveLength(3);
    fireEvent.change(screen.getByTestId('settings8-shortcuts-search'), { target: { value: 'terminal' } });
    expect(screen.queryByTestId('settings8-shortcuts-im')).toBeNull();
  });

  // 0.8.3 WS-1: Option-click opens a link in the default browser. One fixed,
  // read-only row under Navigation, found by its label or the modifier words.
  it('lists Option-click for links under Navigation and finds it by search', () => {
    renderSettingsPage('shortcuts', config());
    const section = screen.getByTestId('settings8-shortcuts-navigation');
    const card = screen.getByTestId('settings8-shortcuts-links');
    expect(section.contains(card)).toBe(true);
    expect(card.querySelectorAll('.set-shortcut')).toHaveLength(1);
    expect(card.textContent).toContain('Open a link in your default browser');
    expect([...card.querySelectorAll('kbd')].map(kbd => kbd.textContent)).toEqual(['⌥', 'Click']);
    expect(card.querySelector('button')).toBeNull();
    const search = screen.getByTestId('settings8-shortcuts-search');
    for (const query of ['default browser', 'option', 'alt', 'click']) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByTestId('settings8-shortcuts-links')).toBeTruthy();
    }
    fireEvent.change(search, { target: { value: 'unread' } });
    expect(screen.queryByTestId('settings8-shortcuts-links')).toBeNull();
    fireEvent.change(search, { target: { value: 'terminal' } });
    expect(screen.queryByTestId('settings8-shortcuts-links')).toBeNull();
  });

  it('gives Diffs a functional settings page backed by tools preferences', async () => {
    renderSettingsPage('files', config());
    fireEvent.change(screen.getByRole('combobox', { name: 'Default layout' }), {
      target: { value: 'stacked' },
    });
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({
      tools: {
        ...DEFAULT_TOOL_PREFERENCES,
        diffs: { ...DEFAULT_TOOL_PREFERENCES.diffs, layout: 'stacked' },
      },
    }));
  });
});

describe('Settings › app data for the ported pages', () => {
  // v0.8.2 WS-6a: App passes appData itself, so the fallback that read it
  // from the hosted SettingsBody element (renderLegacy) went with it.
  it('reads apps from the host appData App passes', () => {
    renderSettingsPage('openwith', config(), { apps: ['Cursor'] });
    const add = screen.getByRole('combobox', { name: 'Add application' }) as HTMLSelectElement;
    expect([...add.options].map(option => option.value)).toContain('Cursor');
    expect(document.getElementById('settings-section-appearance')).toBeNull();
  });

  it('renders with no app data at all (empty lists)', () => {
    renderSettingsPage('openwith', config(), {}, { appData: undefined });
    expect(document.getElementById('settings-section-openwith')).not.toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Add application' })).toBeNull();
  });
});
