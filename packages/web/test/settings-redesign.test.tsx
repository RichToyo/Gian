import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  DEFAULT_LAYOUT_PREFERENCES,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_TOOL_PREFERENCES,
} from '@gian/shared';
import type { SystemConfig } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsBody } from '../src/components/SettingsBody.js';
import * as api from '../src/api.js';
import * as bots from '../src/bots/bots-store.js';
import { renderWithOperations } from './operation-test-utils.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn(async patch => ({ ...config(), ...patch })),
    loadAgents: vi.fn().mockResolvedValue([]),
    loadProxies: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('../src/bots/bots-store.js', async () => {
  const actual = await vi.importActual<typeof import('../src/bots/bots-store.js')>('../src/bots/bots-store.js');
  return { ...actual, refreshBots: vi.fn(async () => undefined) };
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

  it('keeps the directory and active page in one Settings surface', () => {
    const onSectionChange = vi.fn();
    const { container } = renderWithOperations(
      <SettingsBody config={config()} activeSection="appearance" onSectionChange={onSectionChange} />,
    );
    expect(container.querySelector('.settings2-internal-nav')).not.toBeNull();
    expect(container.querySelector('.settings-nav-inspector')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
    expect(onSectionChange).toHaveBeenCalledWith('chat');
  });

  it('shows one page at a time: General holds Appearance only (sizes come from dragging)', () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="appearance" />);
    const visible = [...document.querySelectorAll<HTMLElement>('[data-settings-section]')]
      .filter(section => !section.hidden)
      .map(section => section.dataset.settingsSection);
    expect(visible).toEqual(['appearance']);
    expect(document.getElementById('settings-section-layout')).toBeNull();
    expect(screen.queryByText('Sidebar width')).toBeNull();
    expect(screen.getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'page');
  });

  it('opens the page that holds a deep-linked section', () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="updates" />);
    expect(document.getElementById('settings-section-updates')!.hidden).toBe(false);
    expect(document.getElementById('settings-section-notifications')!.hidden).toBe(false);
    expect(document.getElementById('settings-section-appearance')!.hidden).toBe(true);
    expect(screen.getByRole('button', { name: 'Notifications & Updates' })).toHaveAttribute('aria-current', 'page');
  });

  it('lists pages, not sections, in the side list', () => {
    const { container } = renderWithOperations(<SettingsBody config={config()} />);
    const navigation = container.querySelector('.settings2-internal-nav')!;
    const labels = [...navigation.querySelectorAll<HTMLButtonElement>('.s2-navitem')].map(button => button.textContent);
    expect(labels).toEqual([
      'General', 'Chat', 'Workbench', 'Browser & Terminal', 'Open with', 'Shortcuts', 'Notifications & Updates',
      'Remote', 'Company IM', 'Account', 'Archive',
    ]);
    // Adopt (native CLI session adoption) was removed.
    expect(labels).not.toContain('Adopt');
  });

  it('keeps Archive as the standalone page at the bottom (Workspaces moved to the rail)', () => {
    const { container } = renderWithOperations(
      <SettingsBody config={config()} activeSection="archive" workspaces={[]} />,
    );
    expect(screen.getByTestId('settings-archive-page')).toBeTruthy();
    expect(document.getElementById('settings-section-appearance')).toBeNull();
    const navigation = container.querySelector('.settings2-internal-nav')!;
    const labels = [...navigation.querySelectorAll<HTMLButtonElement>('.s2-navitem')]
      .map(button => button.textContent);
    expect(labels.at(-1)).toBe('Archive');
    // The Workspaces management page is gone (2026-09-06): its section key is
    // unknown to the nav, so a stale value falls back to the continuous doc.
    expect(screen.queryByTestId('settings-workspaces-page')).toBeNull();
  });

  it('replaces every Settings slider with a minus/value/plus stepper', async () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="terminal" />);
    expect(screen.queryAllByRole('slider')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Increase Line height' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({
      terminal: expect.objectContaining({ line_height: DEFAULT_TERMINAL_PREFERENCES.line_height + 0.05 }),
    }));
  });

  it('keeps each boolean switch label visible only once', () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="files" />);
    expect(screen.getAllByText('Compact folders')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: 'Compact folders' })).toBeTruthy();
  });

  it('uses command-based Keymap entries without Provider or approval commands', () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="keymap" />);
    expect(screen.getByText('Later')).toBeTruthy();
    expect(screen.queryByText('New Claude session')).toBeNull();
    expect(screen.queryByText('New Codex session')).toBeNull();
    expect(screen.queryByText(/allow once/i)).toBeNull();
    const terminalCapture = document.querySelector<HTMLButtonElement>('.shortcut-capture[aria-label="Terminal"]');
    expect(terminalCapture?.textContent).toBe('⌘6');
  });

  it('gives Diffs a functional settings page backed by tools preferences', async () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="diffs" />);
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

describe('Settings account without GitHub (GianDev)', () => {
  afterEach(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; });

  it('shows this Mac and the guide, with no GitHub controls, in GianDev', () => {
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'development' };
    renderWithOperations(
      <SettingsBody config={config()} activeSection="account" identity={{ provider: 'host', username: 'dev' }} onSignOut={vi.fn()} />,
    );
    const account = document.getElementById('settings-section-account')!;
    expect(within(account).getByText('This Mac')).toBeTruthy();
    expect(within(account).queryByText('dev')).toBeNull();
    expect(within(account).getByRole('button', { name: 'Show getting started guide' })).toBeTruthy();
    expect(within(account).queryByRole('button', { name: /GitHub|Sign out/ })).toBeNull();
  });

  it('turns Bots on and off from Chat, then reads the bot list again', async () => {
    const view = renderWithOperations(<SettingsBody config={config({ assistants_enabled: false })} activeSection="chat" />);
    const chat = document.getElementById('settings-section-chat')!;
    const toggle = within(chat).getByTestId('settings-bots-enabled') as HTMLInputElement;
    expect(within(chat).getByText('Bots')).toBeTruthy();
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ assistants_enabled: true }));
    await waitFor(() => expect(bots.refreshBots).toHaveBeenCalled());

    // Bots are on unless turned off.
    view.rerender(<SettingsBody config={config()} activeSection="chat" />);
    expect((within(chat).getByTestId('settings-bots-enabled') as HTMLInputElement).checked).toBe(true);
  });

  it('offers GitHub as an optional connection on production Gian', async () => {
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'production', githubAuth: {
      getState: vi.fn().mockResolvedValue({ status: 'signed_out' }), start: vi.fn(), finish: vi.fn(), cancel: vi.fn(), signOut: vi.fn(),
    } };
    renderWithOperations(
      <SettingsBody config={config()} activeSection="account" identity={{ provider: 'host', username: 'dev' }} onSignOut={vi.fn()} />,
    );
    const account = document.getElementById('settings-section-account')!;
    expect(within(account).getByText('This Mac')).toBeTruthy();
    expect(within(account).getByText(/GitHub is optional/)).toBeTruthy();
    await waitFor(() => expect(within(account).getByRole('button', { name: 'Connect GitHub' })).toBeEnabled());
  });

  it('lets production Gian disconnect a connected GitHub account', () => {
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'production', githubAuth: { getState: vi.fn().mockResolvedValue({ status: 'signed_in' }), cancel: vi.fn() } };
    renderWithOperations(
      <SettingsBody config={config()} activeSection="account" onSignOut={vi.fn()} identity={{ provider: 'github', user: {
        id: 42, login: 'octocat', name: 'The Octocat',
        avatarUrl: 'https://avatars.githubusercontent.com/u/42', profileUrl: 'https://github.com/octocat',
      } }} />,
    );
    const account = document.getElementById('settings-section-account')!;
    expect(within(account).getByText('The Octocat')).toBeTruthy();
    expect(within(account).getByRole('button', { name: 'Disconnect GitHub' })).toBeTruthy();
    expect(within(account).queryByRole('button', { name: 'Connect GitHub' })).toBeNull();
  });
});
