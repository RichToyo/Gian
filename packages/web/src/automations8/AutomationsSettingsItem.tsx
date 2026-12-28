import { useSettingsHost } from '../settings/host.js';

/** Settings › Automations: the page of the rail, which the App lends with its bots,
 *  sessions and links; its list in a column of the page. */
export const AutomationsSettingsItem = () => <>{useSettingsHost().renderAutomations?.() ?? null}</>;
