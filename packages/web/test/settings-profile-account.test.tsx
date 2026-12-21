import { screen, waitFor, within } from '@testing-library/react';
import {
  DEFAULT_LAYOUT_PREFERENCES,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_TOOL_PREFERENCES,
} from '@gian/shared';
import type { SystemConfig } from '@gian/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

// v0.8.2 WS-3b: moved from settings-redesign.test.tsx ("Settings account
// without GitHub"). The 0.7.7 Account section left SettingsBody; its
// controls live on Profile & Account (ia-removal-map.md §2.2 item 0), so
// the same cases run against that page's Account card. Copy follows the
// card: "Local · this Mac" and "Show guide".
describe('Settings › Profile & Account: account', () => {
  afterEach(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; });

  it('shows this Mac and the guide, with no GitHub controls, in GianDev', () => {
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'development' };
    renderSettingsPage('profile', config(), {}, { identity: { provider: 'host', username: 'dev' }, onSignOut: vi.fn() });
    const account = screen.getByTestId('settings8-account');
    expect(within(account).getByText(/this Mac/)).toBeTruthy();
    expect(within(account).queryByText('dev')).toBeNull();
    expect(within(account).getByRole('button', { name: 'Show guide' })).toBeTruthy();
    expect(within(account).queryByRole('button', { name: /GitHub|Sign out/ })).toBeNull();
  });

  it('offers GitHub as an optional connection on production Gian', async () => {
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'production', githubAuth: {
      getState: vi.fn().mockResolvedValue({ status: 'signed_out' }), start: vi.fn(), finish: vi.fn(), cancel: vi.fn(), signOut: vi.fn(),
    } };
    renderSettingsPage('profile', config(), {}, { identity: { provider: 'host', username: 'dev' }, onSignOut: vi.fn() });
    const account = screen.getByTestId('settings8-account');
    expect(within(account).getByText(/this Mac/)).toBeTruthy();
    expect(within(account).getByText(/GitHub is optional/)).toBeTruthy();
    await waitFor(() => expect(within(account).getByRole('button', { name: 'Connect GitHub' })).toBeEnabled());
  });

  it('lets production Gian disconnect a connected GitHub account', () => {
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'production', githubAuth: { getState: vi.fn().mockResolvedValue({ status: 'signed_in' }), cancel: vi.fn() } };
    renderSettingsPage('profile', config(), {}, { onSignOut: vi.fn(), identity: { provider: 'github', user: {
      id: 42, login: 'octocat', name: 'The Octocat',
      avatarUrl: 'https://avatars.githubusercontent.com/u/42', profileUrl: 'https://github.com/octocat',
    } } });
    const account = screen.getByTestId('settings8-account');
    expect(within(account).getByText('The Octocat')).toBeTruthy();
    expect(within(account).getByRole('button', { name: 'Disconnect GitHub' })).toBeTruthy();
    expect(within(account).queryByRole('button', { name: 'Connect GitHub' })).toBeNull();
  });
});
