import { useEffect, useState } from 'react';
import type { NotificationPreferences, SystemConfig } from '@gian/shared';
import { DEFAULT_NOTIFICATION_PREFERENCES } from '@gian/shared';
import type { GianDesktopNotificationState } from '../../desktop-bridge.js';
import { desktopBridge } from '../../desktop-bridge.js';
import { useT } from '../../i18n/index.js';
import {
  browserNotificationPermission,
  loadDeviceNotificationPrefs,
  requestDesktopNotificationPermission,
  saveDeviceNotificationPrefs,
  type BrowserNotificationPermission,
  type DeviceNotificationPrefs,
} from '../../notifications.js';
import { Button, Row, Section } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { useSlackChannels } from '../slack-bridge/slack-watch.js';
import { SettingsPageBody, ToggleRow } from './page-kit.js';

const SESSIONS = [
  ['approval_needed', 'settings.notifications.approvalNeeded'],
  ['session_done', 'settings.notifications.sessionDone'],
  ['errors', 'settings.notifications.errors'],
] as const;
/** Messages in the IM (v0.8.7). A Host from before has none of them. */
const MESSAGES = [
  ['direct_messages', 'settings.notifications.directMessages'],
  ['mentions', 'settings.notifications.mentions'],
  ['channel_messages', 'settings.notifications.channelMessages'],
  ['slack_channels', 'settings.notifications.slackChannels'],
] as const;

/**
 * Settings › Notifications (v0.8.2 WS-3b): the user-level switch and what
 * notifies, in sessions and in messages (`config.notifications`, saved with
 * `settings.save`; a conversation can have its own choice, in its menu), and
 * this device's sound and OS permission (the native service on the signed
 * desktop app, localStorage in a browser). Was the Notifications half of
 * General › More › Notifications & Updates.
 */
export function NotificationsPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-notifications" sections={['notifications']} config={config}>
      {loaded => <NotificationsBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

function NotificationsBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const notifications = desktopBridge()?.notifications;
  const native = notifications?.native === true;
  const preferences = config.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES;
  // Only what this Host has: it refuses a choice it doesn't know.
  const messages = MESSAGES.filter(([key]) => config.notifications?.[key] !== undefined);
  const mirrored = useSlackChannels() || preferences.slack_channels === false;
  const [permission, setPermission] = useState<BrowserNotificationPermission>(browserNotificationPermission());
  // Device-level consent and sound: the native service on the signed
  // desktop app, localStorage (v2) in a plain browser.
  const [device, setDevice] = useState<DeviceNotificationPrefs>(loadDeviceNotificationPrefs());
  const [supported, setSupported] = useState(browserNotificationPermission() !== 'unsupported');
  const [lastError, setLastError] = useState<'delivery_failed' | 'withdraw_failed' | null>(null);
  const [registryError, setRegistryError] = useState<'persist_failed' | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const syncPermission = () => setPermission(browserNotificationPermission());
    window.addEventListener('focus', syncPermission);
    if (!native || !notifications) {
      setDevice(loadDeviceNotificationPrefs());
      setSupported(browserNotificationPermission() !== 'unsupported');
      return () => window.removeEventListener('focus', syncPermission);
    }
    const applyState = (state: GianDesktopNotificationState) => {
      setDevice(state.preferences);
      setSupported(state.supported);
      setLastError(state.lastError);
      setRegistryError(state.registryError ?? null);
    };
    const unsubscribe = notifications.onStateChanged(applyState);
    void notifications.getState().then(applyState);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', syncPermission);
    };
  }, [native, notifications]);

  async function applyDevice(next: DeviceNotificationPrefs) {
    saveDeviceNotificationPrefs(next);
    setDevice(next);
    if (!native || !notifications) return;
    const state = await notifications.updatePreferences(next);
    setDevice(state.preferences);
    setSupported(state.supported);
    setLastError(state.lastError);
    setRegistryError(state.registryError ?? null);
  }

  async function setMasterEnabled(enabled: boolean) {
    setSaving(true);
    try {
      patch({ notifications: { ...preferences, enabled } });
      if (!enabled) return;
      // Turning the user-level switch on runs this device's consent flow:
      // the OS permission gesture first, then the device-level flag.
      const nextPermission = await requestDesktopNotificationPermission();
      setPermission(nextPermission);
      if (nextPermission === 'granted' && !device.desktop) {
        await applyDevice({ ...device, desktop: true });
      }
    } finally {
      setSaving(false);
    }
  }

  async function setSound(value: boolean) {
    setSaving(true);
    try {
      await applyDevice({ ...device, sound: value });
    } finally {
      setSaving(false);
    }
  }

  const permissionDenied = permission === 'denied';
  const kindsDisabled = saving || !preferences.enabled;
  const deliveryProblems = [
    lastError === 'delivery_failed' && 'settings.notifications.deliveryFailed',
    lastError === 'withdraw_failed' && 'settings.notifications.withdrawFailed',
    registryError === 'persist_failed' && 'settings.notifications.registryFailed',
  ].filter((key): key is string => Boolean(key));
  const kind = (key: Exclude<keyof NotificationPreferences, 'enabled'>, labelKey: string, help?: string) => (
    <ToggleRow
      key={key}
      label={t(labelKey)}
      {...(help ? { help } : {})}
      checked={preferences[key] === true}
      disabled={kindsDisabled}
      onChange={value => patch({ notifications: { ...preferences, [key]: value } })}
    />
  );
  // Words next to the switch only when macOS stands in the way.
  const blocked = !supported
    ? t('settings.notifications.status.unsupported')
    : permissionDenied ? t('settings.notifications.status.denied') : null;

  return (
    <>
      <Section id="settings-section-notifications" data-settings-section="notifications">
        <ToggleRow
          label={t('settings.notifications.desktop')}
          help={blocked ? <><span className="set-warn">{blocked}</span>{' · '}{t('settings.notifications.scopeHint')}</> : t('settings.notifications.scopeHint')}
          checked={preferences.enabled}
          disabled={saving}
          onChange={enabled => { void setMasterEnabled(enabled); }}
          extra={permissionDenied && native && notifications ? (
            <Button size="sm" onClick={() => { void notifications.openSystemSettings(); }}>
              {t('settings.notifications.openSettings')}
            </Button>
          ) : undefined}
        />
      </Section>

      <Section title={t('settings8.notifications.sessions')}>{SESSIONS.map(([key, label]) => kind(key, label))}</Section>
      {messages.length > 0 && (
        <Section title={t('settings8.notifications.messages')}>
          {messages.map(([key, label]) => (key === 'slack_channels' && !mirrored ? null
            : kind(key, label, key === 'channel_messages' ? t('settings.notifications.channelMessages.help') : undefined)))}
        </Section>
      )}

      <Section title={t('settings8.notifications.thisDevice')}>
        <ToggleRow
          label={t('settings.notifications.sound')}
          checked={device.sound}
          disabled={saving || !supported}
          onChange={value => { void setSound(value); }}
        />
        {deliveryProblems.map(key => <Row key={key} label={t('settings.notifications.delivery')} help={t(key)} />)}
        <Row label={t('settings.notifications.lifecycle')} help={t('settings.notifications.lifecycleValue')} />
      </Section>
    </>
  );
}
