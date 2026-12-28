import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { GianBrowserApi, SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetFeedback,
  getSnapshot,
  resolveConfirm,
} from '../src/feedback.js';
import { renderSettingsPage } from './settings-page-harness.js';
import { optionsOf } from './select.js';

const config: SystemConfig = {
  host: '127.0.0.1', port: 8990, workspace_root: '~/Coding',
  theme: 'warm', accent: 'plum', density: 'cozy', locale: 'en',
  font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
  terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
  default_claude_model: '', default_claude_effort: '',
  default_codex_model: '', default_codex_effort: '',
  auth_username: '', external_editors: [], open_apps: {},
};

const clearData = vi.fn().mockResolvedValue(true);

beforeEach(() => {
  __resetFeedback();
  clearData.mockClear();
  window.gianDesktop = {
    browser: {
      clearData,
    } as unknown as GianBrowserApi,
  };
});

afterEach(() => {
  __resetFeedback();
  delete window.gianDesktop;
});

describe('Settings Browser integration', () => {
  it.each([['system', 'Default browser'], ['gian', 'Gian Browser panel']] as const)(
    'shows the saved conversation target %s', (target, label) => {
      const stored = target === 'system' ? config : { ...config, conversation_link_target: target };
      renderSettingsPage('browser', stored);
      expect(screen.getByRole('combobox', { name: 'Open links in' })).toHaveTextContent(label);
    },
  );

  it('shows Browser as the default HTML opener', () => {
    renderSettingsPage('openwith', config);
    const webSelect = screen.getByLabelText('Web (HTML)') as HTMLButtonElement;
    expect(webSelect.value).toBe('@browser');
    expect(optionsOf(webSelect).some(option => option.label === 'Browser')).toBe(true);
  });

  it('confirms and clears the isolated Browser profile through an operation', async () => {
    renderSettingsPage('browser', config);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Browser data' }));
    const record = getSnapshot().confirms.at(-1);
    expect(record?.message).toMatch(/signs Browser out/i);
    resolveConfirm(record!.id, true);
    await waitFor(() => expect(clearData).toHaveBeenCalledTimes(1));
  });
});
