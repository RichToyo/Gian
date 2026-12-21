import { useSettingsHost } from '../settings/host.js';
import { ListDetailShell } from './settings-frame.js';

/**
 * Settings › Automations (v0.8.2 WS-3c): the registry page. The App lends
 * the page (`renderAutomations`, with its bots, sessions and links); the
 * shell draws the shared title row above it.
 */
export function AutomationsSettingsItem() {
  const host = useSettingsHost();
  return <ListDetailShell>{host.renderAutomations?.() ?? null}</ListDetailShell>;
}
