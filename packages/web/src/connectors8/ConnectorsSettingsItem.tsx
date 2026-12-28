import { useSettingsHost } from '../settings/host.js';

/** Settings › Connectors: the page of the rail, which the App lends with its bots,
 *  sessions and links; its list in a column of the page. */
export const ConnectorsSettingsItem = () => <>{useSettingsHost().renderConnectors?.() ?? null}</>;
