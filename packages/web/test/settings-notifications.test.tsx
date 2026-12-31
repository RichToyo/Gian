import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemConfig } from '@gian/shared';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TERMINAL_PREFERENCES,
} from '@gian/shared';
import type {
  GianDesktopNotificationPreferences,
  GianDesktopNotificationsApi,
  GianDesktopNotificationState,
} from '../src/desktop-bridge.js';
import { loadDeviceNotificationPrefs } from '../src/notifications.js';
import { resetSlackWatch } from '../src/settings/slack-bridge/slack-watch.js';
import { renderSettingsPage } from './settings-page-harness.js';
import * as api from '../src/api.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn().mockImplementation(async partial => ({ ...config(), ...partial })),
  };
});

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
}

/** What a Host says that has the choices for messages (v0.8.7). */
const PREFERENCES = {
  ...DEFAULT_NOTIFICATION_PREFERENCES,
  direct_messages: true, mentions: true, channel_messages: false, slack_channels: true,
};
const originalNotification = globalThis.Notification;

function config(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    host: '127.0.0.1', port: 8991, workspace_root: '~/Coding',
    theme: 'warm', accent: 'ember', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model: '', default_codex_effort: '',
    auth_username: '', external_editors: [],
    notifications: { ...PREFERENCES },
    ...overrides,
  };
}

function installNotification(permission: NotificationPermission) {
  FakeNotification.permission = permission;
  FakeNotification.requestPermission = vi.fn(async () => FakeNotification.permission);
  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    writable: true,
    value: FakeNotification,
  });
}

function installNativeNotifications(
  initialPreferences: GianDesktopNotificationPreferences,
) {
  let current: GianDesktopNotificationState = {
    supported: true,
    preferences: initialPreferences,
    lastError: null,
  };
  let listener: ((state: GianDesktopNotificationState) => void) | null = null;
  const notifications: GianDesktopNotificationsApi = {
    native: true,
    getState: vi.fn(async () => current),
    updatePreferences: vi.fn(async preferences => {
      current = { ...current, preferences };
      listener?.(current);
      return current;
    }),
    setContext: vi.fn(async () => true),
    openSystemSettings: vi.fn(async () => true),
    onStateChanged: vi.fn(next => {
      listener = next;
      return () => { listener = null; };
    }),
  };
  window.gianDesktop = { notifications };
  return notifications;
}

describe('Settings › Notifications page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    delete window.gianDesktop;
    resetSlackWatch();
    installNotification('default');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    delete window.gianDesktop;
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
  });

  const names = (section: string) => within(screen.getByRole('heading', { name: section }).closest('section')!).getAllByRole('switch').map(item => document.getElementById(item.getAttribute('aria-labelledby')!)!.textContent);

  it('has what notifies in sessions, then in messages, and saves one choice with the others (v0.8.7)', async () => {
    renderSettingsPage('notifications', config());
    await screen.findByRole('switch', { name: 'Direct messages' });
    expect(names('Sessions')).toEqual(['Approvals and questions', 'Completed turns', 'Agent errors']);
    // Nothing is mirrored from Slack here: that choice would do nothing.
    expect(names('Messages')).toEqual(['Direct messages', 'Mentions and replies in your threads', 'Other channel messages']);
    fireEvent.click(screen.getByRole('switch', { name: 'Other channel messages' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ notifications: { ...PREFERENCES, channel_messages: true } }));
  });

  it('has no choices for messages with a Host that doesn\'t know them, and sends it none', async () => {
    renderSettingsPage('notifications', config({ notifications: { ...DEFAULT_NOTIFICATION_PREFERENCES } }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Agent errors' }));
    expect(screen.queryByRole('heading', { name: 'Messages' })).toBeNull();
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ notifications: { ...DEFAULT_NOTIFICATION_PREFERENCES, errors: false } }));
  });

  it.each([[true, 1], [false, 0]])('the choice for channels from Slack: with %s mirrored channels', async (mirrored, shown) => {
    resetSlackWatch({ kind: 'ready', status: { localChannelMappings: mirrored ? [{}] : [] } as never });
    renderSettingsPage('notifications', config());
    await screen.findByRole('switch', { name: 'Direct messages' });
    expect(screen.queryAllByRole('switch', { name: 'Channels mirrored from Slack' })).toHaveLength(shown);
  });

  it('keeps the Slack choice while it is off, so that it can be turned on again', async () => {
    renderSettingsPage('notifications', config({ notifications: { ...PREFERENCES, slack_channels: false } }));
    expect(await screen.findByRole('switch', { name: 'Channels mirrored from Slack' })).not.toBeChecked();
  });

  it('patches the user-level master switch and performs the device consent flow', async () => {
    const notifications = installNativeNotifications({ desktop: false, sound: false });
    FakeNotification.requestPermission = vi.fn(async () => 'granted');
    renderSettingsPage('notifications', config({ notifications: { ...PREFERENCES, enabled: false } }));

    fireEvent.click(await screen.findByRole('switch', { name: 'System notifications' }));

    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({
      notifications: { ...PREFERENCES, enabled: true },
    }));
    await waitFor(() => expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(notifications.updatePreferences).toHaveBeenCalledWith({
      desktop: true,
      sound: false,
    }));
    expect(loadDeviceNotificationPrefs().desktop).toBe(true);
  });

  it('keeps the master switch on when the OS permission is denied and offers macOS Settings', async () => {
    const notifications = installNativeNotifications({ desktop: false, sound: false });
    installNotification('denied');
    renderSettingsPage('notifications', config({ notifications: { ...PREFERENCES, enabled: false } }));

    fireEvent.click(await screen.findByRole('switch', { name: 'System notifications' }));

    // Denied consent must not silently revert the user-level switch…
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({
      notifications: { ...PREFERENCES, enabled: true },
    }));
    // …and must not grant device-level consent.
    expect(notifications.updatePreferences).not.toHaveBeenCalledWith({
      desktop: true,
      sound: false,
    });
    expect(await screen.findByText('Blocked by macOS')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open macOS Settings' }));
    expect(notifications.openSystemSettings).toHaveBeenCalledTimes(1);
  });

  it('patches a kind switch through the Host settings section', async () => {
    installNotification('granted');
    installNativeNotifications({ desktop: true, sound: false });
    renderSettingsPage('notifications', config());

    fireEvent.click(await screen.findByRole('switch', { name: 'Completed turns' }));

    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({
      notifications: { ...PREFERENCES, session_done: false },
    }));
  });

  it('disables the kind switches while the master switch is off', async () => {
    installNotification('granted');
    installNativeNotifications({ desktop: true, sound: false });
    renderSettingsPage('notifications', config({ notifications: { ...PREFERENCES, enabled: false } }));

    expect(await screen.findByRole('switch', { name: 'Completed turns' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Approvals and questions' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Agent errors' })).toBeDisabled();
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('keeps sound device-level through the native service', async () => {
    installNotification('granted');
    const notifications = installNativeNotifications({ desktop: true, sound: false });
    renderSettingsPage('notifications', config());

    fireEvent.click(await screen.findByRole('switch', { name: 'Sound' }));

    await waitFor(() => expect(notifications.updatePreferences).toHaveBeenCalledWith({
      desktop: true,
      sound: true,
    }));
    // Sound never enters the user-level Host settings patch.
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('stores sound in v2 localStorage on the browser fallback', async () => {
    installNotification('granted');
    renderSettingsPage('notifications', config());

    fireEvent.click(await screen.findByRole('switch', { name: 'Sound' }));

    await waitFor(() => expect(loadDeviceNotificationPrefs().sound).toBe(true));
    expect(JSON.parse(localStorage.getItem('gian.notificationPrefs.v2')!)).toEqual({
      desktop: true,
      sound: true,
    });
  });
});
