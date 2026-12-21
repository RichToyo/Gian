import { useSettingsHost } from '../settings/host.js';
import { ListDetailShell } from '../automations8/settings-frame.js';

/**
 * Settings › Connectors (v0.8.2 WS-3c): the registry page. The App lends
 * the page (`renderConnectors`, with its bots, sessions and links); the
 * shell draws the shared title row above it.
 */
export function ConnectorsSettingsItem() {
  const host = useSettingsHost();
  return <ListDetailShell>{host.renderConnectors?.() ?? null}</ListDetailShell>;
}
