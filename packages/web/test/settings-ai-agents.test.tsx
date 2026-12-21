import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { renderSettingsPage } from './settings-page-harness.js';
import { __resetFeedback } from '../src/feedback.js';

// WP4 (issue #146): the Settings → AI Agents section no longer manages
// Agents; they live on Settings › Agents & Usage (My Agents + Proxy
// Catalog). The management surface itself is covered by
// agents-view.test.tsx.

function config(): SystemConfig {
  return {
    host: '127.0.0.1',
    port: 8991,
    workspace_root: '~/Coding',
    theme: 'warm',
    accent: 'ember',
    density: 'cozy',
    locale: 'en',
    font_scale_chrome: 'md',
    font_scale_chat: 'md', chat_font_size: 14, chat_font_family: 'system',
    font_scale_code: 'md',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '',
    default_claude_effort: '',
    default_codex_model: '',
    default_codex_effort: '',
    auth_username: '',
    external_editors: [],
  };
}

describe('Settings › Agents (the retired AI Agents section)', () => {
  it('opens General for the retired section; Settings holds no Agent card', () => {
    __resetFeedback();
    // v0.8.2 WS-6a: SettingsBody is gone; its last page, Appearance, is
    // the registry page the retired section's neighbours open.
    renderSettingsPage('appearance', config());
    // The retired AI Agents section opens General instead.
    expect(document.getElementById('settings-section-executors')).toBeNull();
    expect(document.getElementById('settings-section-appearance')!.hidden).toBe(false);
    expect(screen.queryByText(/moved to the Agents page/)).toBeNull();
    // The legacy body no longer renders its own side list or Agents link.
    expect(screen.queryByTestId('settings-open-agents-page')).toBeNull();
  });
});
