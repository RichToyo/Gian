import { AgentsPageChromeProvider } from '../../agents/agents-page-context.js';
import { useSettingsHost } from '../host.js';
import type { SettingsPageProps } from '../registry.js';

/** Settings › Agents: the page of the rail (views/AgentsView.tsx, with its data
 *  and dialogs), its list in a column of the page. */
export function AgentsPage({ config, navigate }: SettingsPageProps) {
  const host = useSettingsHost();
  return <AgentsPageChromeProvider value={{ config, openUpdates: () => navigate('updates'), openDelegation: () => navigate('delegation') }}>{host.renderAgents()}</AgentsPageChromeProvider>;
}
