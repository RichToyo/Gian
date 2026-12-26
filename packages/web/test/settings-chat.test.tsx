import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderSettingsPage } from './settings-page-harness.js';
import * as api from '../src/api.js';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn().mockImplementation(async partial => ({ ...baseConfig(), ...partial })),
    loadProxyModels: vi.fn().mockResolvedValue([]),
  };
});

function baseConfig(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    host: '127.0.0.1', port: 8991, workspace_root: '~/Coding',
    theme: 'warm', accent: 'ember', density: 'cozy', locale: 'zh-CN',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model:  '', default_codex_effort:  '',
    auth_username: '', external_editors: [],
    ...overrides,
  };
}

// v0.8.2 WS-3b: moved from settings-appearance.test.tsx ("SettingsBody Chat
// section") with the Chat page (settings/pages/ChatPage.tsx).
describe('Settings › Chat page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    delete window.gianDesktop;
  });

  it('sets the chat font size in concrete px', async () => {
    renderSettingsPage('chat', baseConfig());
    const select = screen.getByRole('combobox', { name: 'Font size' }) as HTMLSelectElement;
    expect(select.value).toBe('14');
    expect(Array.from(select.options).map(option => option.textContent))
      .toEqual(['12px', '13px', '14px', '15px', '16px', '17px', '17.5px', '18px', '19px', '20px']);
    fireEvent.change(select, { target: { value: '16' } });
    await waitFor(() => {
      expect(api.saveSettings).toHaveBeenCalledWith({ chat_font_size: 16 });
    });
  });

  it('switches the chat font family', async () => {
    renderSettingsPage('chat', baseConfig());
    const select = screen.getByRole('combobox', { name: 'Font' }) as HTMLSelectElement;
    expect(Array.from(select.options).map(option => option.textContent)).toEqual(['Lato (default)', 'macOS system font', 'Manrope', 'Instrument Serif', 'JetBrains Mono']);
    expect(select.selectedOptions[0]).toHaveTextContent('Lato (default)');
    for (const value of ['mono', 'macos']) {
      fireEvent.change(select, { target: { value } });
      await waitFor(() => {
        expect(api.saveSettings).toHaveBeenCalledWith({ chat_font_family: value });
      });
    }
  });

  it('keeps the minimap toggle in the Chat section', () => {
    renderSettingsPage('chat', baseConfig());
    // A Row switch: named by its label, described by the old hint.
    const toggle = screen.getByRole('switch', { name: 'Message minimap' });
    expect(toggle).toHaveAccessibleDescription(/show a rail/i);
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(localStorage.getItem('gian.transcript.minimap')).toBe('1');
  });

  it('keeps Chat controls on the Chat page, not on General', () => {
    const { unmount } = renderSettingsPage('appearance', baseConfig());
    expect(screen.queryByRole('combobox', { name: 'Font size' })).toBeNull();
    expect(document.getElementById('settings-section-chat')).toBeNull();
    unmount();
    renderSettingsPage('chat', baseConfig());
    const chat = document.getElementById('settings-section-chat')!;
    expect(chat.hidden).toBe(false);
    expect(within(chat).getByRole('combobox', { name: 'Font size' })).toBeTruthy();
  });
});
