import { AgentsPageChromeProvider } from '../../agents/agents-page-context.js';
import { ListDetailShell } from '../../automations8/settings-frame.js';
import { useSettingsHost } from '../host.js';
import type { SettingsPageProps } from '../registry.js';

/**
 * Settings › Agents (v0.8.2 WS-4a): the list-detail page. The shell draws
 * the title row; the page puts "Run bots" and "Add agent" on it through
 * `ListDetailHeaderActions` and fills the rest with its list and detail.
 * App.tsx renders AgentsView (data, operations, dialogs) via the host.
 */
export function AgentsPage({ config, navigate }: SettingsPageProps) {
  const host = useSettingsHost();
  return (
    <AgentsPageChromeProvider value={{
      config,
      openUpdates: () => navigate('updates'),
    }}>
      <div className="agp-host" data-testid="settings8-agents"><ListDetailShell>{host.renderAgents()}</ListDetailShell></div>
    </AgentsPageChromeProvider>
  );
}
