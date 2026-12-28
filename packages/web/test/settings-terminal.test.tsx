import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  DEFAULT_TERMINAL_PREFERENCES,
  type SystemConfig,
  type TerminalOptions,
} from '@gian/shared';
import { renderSettingsPage } from './settings-page-harness.js';
import * as api from '../src/api.js';
import { choose } from './select.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn().mockImplementation(async partial => ({ ...baseConfig(), ...partial })),
  };
});

const options: TerminalOptions = {
  system_shell: '/bin/zsh',
  shells: [
    { path: '/bin/bash', label: 'bash' },
    { path: '/bin/zsh', label: 'zsh' },
  ],
};

function baseConfig(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    host: '127.0.0.1', port: 8991, workspace_root: '~/Coding',
    theme: 'warm', accent: 'ember', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model: '', default_codex_effort: '',
    auth_username: '', external_editors: [],
    ...overrides,
  };
}

describe('Settings › Terminal page', () => {
  beforeEach(() => vi.clearAllMocks());

  // v0.8.2 WS-3b: Browser and Terminal are two Settings items now (audit
  // S-13), so "keeps Terminal on the Browser & Terminal page" went with the
  // 0.7.7 page model; settings-aliases.test covers `terminal` → Terminal.

  it('renders the complete default terminal preference surface', () => {
    renderSettingsPage('terminal', baseConfig(), { terminalOptions: options });
    const chosen = (name: string) => screen.getByRole('combobox', { name });
    expect(chosen('Font')).toHaveTextContent('JetBrains Mono');
    expect(within(screen.getByRole('group', { name: 'Font size' })).getByText('13px')).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'Line height' })).getByText('1.2')).toBeTruthy();
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Block' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('switch', { name: /Keep the cursor blinking/ })).toBeChecked();
    expect(chosen('Scrollback')).toHaveTextContent('5,000');
    expect(chosen('Default shell')).toHaveTextContent('System default · /bin/zsh');
    expect(screen.getByRole('radio', { name: 'Current context' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Reset defaults' })).toBeDisabled();
  });

  it('saves visual settings as one validated terminal object', async () => {
    renderSettingsPage('terminal', baseConfig(), { terminalOptions: options });
    fireEvent.click(screen.getByRole('button', { name: 'Increase terminal font size' }));
    await waitFor(() => {
      expect(api.saveSettings).toHaveBeenCalledWith({
        terminal: { ...DEFAULT_TERMINAL_PREFERENCES, font_size: 14 },
      });
    });
    vi.mocked(api.saveSettings).mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Increase Line height' }));
    await waitFor(() => {
      expect(api.saveSettings).toHaveBeenCalledWith({
        terminal: { ...DEFAULT_TERMINAL_PREFERENCES, line_height: 1.25 },
      });
    });
  });

  it('saves the selected shell and startup directory for future terminals', async () => {
    renderSettingsPage('terminal', baseConfig(), { terminalOptions: options });
    choose(screen.getByLabelText('Default shell'), '/bin/bash');
    await waitFor(() => {
      expect(api.saveSettings).toHaveBeenCalledWith({
        terminal: { ...DEFAULT_TERMINAL_PREFERENCES, shell: '/bin/bash' },
      });
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Home' }));
    await waitFor(() => {
      expect(api.saveSettings).toHaveBeenCalledWith({
        terminal: { ...DEFAULT_TERMINAL_PREFERENCES, start_directory: 'home' },
      });
    });
  });

  it('restores every terminal preference to its default', async () => {
    renderSettingsPage('terminal', baseConfig({
          terminal: { ...DEFAULT_TERMINAL_PREFERENCES, font_size: 18, cursor_blink: false },
        }), { terminalOptions: options });
    fireEvent.click(screen.getByRole('button', { name: 'Reset defaults' }));
    await waitFor(() => {
      expect(api.saveSettings).toHaveBeenCalledWith({
        terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
      });
    });
  });
});
