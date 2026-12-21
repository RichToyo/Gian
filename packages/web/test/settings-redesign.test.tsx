import { screen } from '@testing-library/react';
import {
  DEFAULT_LAYOUT_PREFERENCES,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_TOOL_PREFERENCES,
} from '@gian/shared';
import type { SystemConfig } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('Panel-2 Settings redesign', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the selected page without a side list of its own (the host lists pages)', () => {
    // v0.8.2 WS-6a: the registry's Appearance page (SettingsBody is gone).
    const { container } = renderSettingsPage('appearance', config());
    expect(container.querySelector('.settings2-internal-nav')).toBeNull();
    expect(container.querySelector('.settings2-mobile-head')).toBeNull();
    expect(container.querySelector('.s2-navitem')).toBeNull();
  });

  it('shows one page at a time: General holds Appearance only (sizes come from dragging)', () => {
    renderSettingsPage('appearance', config());
    const visible = [...document.querySelectorAll<HTMLElement>('[data-settings-section]')]
      .filter(section => !section.hidden)
      .map(section => section.dataset.settingsSection);
    expect(visible).toEqual(['appearance']);
    expect(document.getElementById('settings-section-layout')).toBeNull();
    expect(screen.queryByText('Sidebar width')).toBeNull();
  });

  // v0.8.2 WS-3b: SettingsBody kept only Appearance (WS-6a retired it). The
  // Archive, stepper, Files, Diffs and keymap tests moved to
  // settings-ported-pages.test.tsx and the Account tests to
  // settings-profile-account.test.tsx, rendering the registry pages. The
  // 0.7.7 page model tests ("opens the page that holds a deep-linked
  // section", "groups sections into pages") went with NAV_GROUPS and
  // SETTINGS_PAGES; settings-aliases covers deep links through the
  // registry. "Turns Bots on and off from Chat" went with the Run bots
  // switch (owner decision Q6: it belongs on the Agents page header, WS-4a).
});
